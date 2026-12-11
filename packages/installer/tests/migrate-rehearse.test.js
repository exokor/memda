'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The cut-over runbook's
// dress rehearsal: `migrate --rehearse`, driven through the real migrator entry point
// (`runMigrate({ verb: 'rehearse' })`).
//
// The shape under test: copy a legacy home into a scratch dir, run the WHOLE apply path against a
// sandbox HOME inside that scratch dir, verify, report — and write nowhere else. The fixture is a
// synthetic install home in a temp dir built from the committed manifest (so no column can be
// unclassified); the "machine HOME" is a temp dir too, never the real one.
//
// The refusal tests are the ones the brief names: a scratch/target outside the scratch dir, and the
// real HOME. The happy-path tests pin the three things a rehearsal is for: the copy is consistent
// (database snapshotted, symlink not followed), the apply is sandboxed and verified, and the home that
// was read is byte-identical afterwards.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const { MANIFEST_NAME } = require('../lib/migrate/backup');
const { serviceDownProbe, treeDigest } = require('../lib/migrate/rehearse');
const {
  migratorClosure, migratorSourceHash, currentMigrator, RECEIPT_NAME, INSTALLER_LIB: RECEIPT_LIB, PACKAGE_DIRS, packagesRoot,
} = require('../lib/migrate/receipt');
const { createMaps } = require('../lib/migrate/maps');
const { CURRENT, LEGACY } = require('../lib/brand');
const { tmpDir } = require('./helpers');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const INSTALLER_DIR = path.join(__dirname, '..');
// The installer lib dir and the packages root (the installer package's parent: the repo root in tools,
// `packages/` in the export) come from the MODULE UNDER TEST, never a hard-coded `packages/installer/lib`, so
// the cases below run unchanged in either layout.
const PACKAGES_ROOT = packagesRoot(RECEIPT_LIB);
const LIB_REL = path.relative(PACKAGES_ROOT, RECEIPT_LIB);
const posix = (rel) => rel.split(path.sep).join('/');
// `<installer lib>/<sub>` relative to the packages root, in this layout.
const libMember = (sub) => posix(path.join(LIB_REL, sub));
// `<package dir>/<sub>` relative to the packages root, for the package's directory in THIS layout
// (the checkout's own CTM directory name in tools, `ctm` in the export -- receipt.js PACKAGE_DIRS).
function packageDirIn(root, pkg) {
  const dir = PACKAGE_DIRS[pkg].find((name) => fs.existsSync(path.join(root, name)));
  assert.ok(dir, `no directory for package ${pkg} under ${root} (tried ${PACKAGE_DIRS[pkg].join(', ')})`);
  return dir;
}
const pkgMember = (pkg, sub) => posix(path.join(packageDirIn(PACKAGES_ROOT, pkg), sub));
const COLUMN_CLASSES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8'));

const qi = (name) => `"${String(name).replace(/"/g, '""')}"`;
const INTEGER_COLUMNS = new Set(['importance', 'access_count', 'embed_failed_count', 'occurred_at_ms', 'extraction_attempts', 'generation']);

function createTable(db, table, columns, { pk = null } = {}) {
  const defs = Object.keys(columns).map((column) => `${qi(column)} ${INTEGER_COLUMNS.has(column) ? 'INTEGER' : 'TEXT'}${column === pk ? ' PRIMARY KEY' : ''}`);
  db.exec(`CREATE TABLE ${qi(table)} (${defs.join(', ')})`);
}

function insertRow(db, table, row) {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${qi(table)} (${columns.map(qi).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...columns.map((c) => row[c]));
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// Every path under root with its sha256: the proof that a rehearsal did not write into what it read.
function treeState(root) {
  const out = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) {
        out.push(`${path.relative(root, full)}/`);
        walk(full);
      } else if (stat.isSymbolicLink()) {
        out.push(`${path.relative(root, full)} -> ${fs.readlinkSync(full)}`);
      } else {
        out.push(`${path.relative(root, full)} ${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`);
      }
    }
  };
  walk(root);
  return out;
}

// A synthetic legacy install whose every table/column comes from the committed manifest, so the census
// is clean by construction. `unclassified` adds one entry the manifest does not know, which is the
// migrator's exit-1 refusal (the rehearsal has to survive it and keep the scratch dir).
function syntheticHome(t, { unclassified = false } = {}) {
  const base = tmpDir(t, 'migrate-rehearse-');
  const sourceHome = path.join(base, 'alice');
  const sourceRoot = path.join(sourceHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  const machineHome = path.join(base, 'bob'); // the "real HOME" this run must never write to
  fs.mkdirSync(dataDir, { recursive: true });

  const core = new DatabaseSync(path.join(dataDir, 'core.db'));
  createTable(core, 'worker_sessions', COLUMN_CLASSES.dbs['core.db'].tables.worker_sessions, { pk: 'ctm_session_id' });
  insertRow(core, 'worker_sessions', {
    ctm_session_id: 's1',
    parent_ctm_session_id: '',
    parent_input: 'do the thing',
    agent: 'claude',
    route_alias: 'default',
    model: '',
    report_path: `${sourceRoot}/data/worker-reports/r1.md`,
    created_at: '2026-01-01T00:00:00Z',
    terminal_at: '',
    terminal_status: '',
    failure_json: '',
    consumed_at: '',
    acknowledged_at: '',
    hidden_at: '',
    launch_json: JSON.stringify({ briefPath: `${sourceRoot}/data/brief.md`, cwd: `${sourceRoot}/work`, ownedPaths: [`${sourceRoot}/work/a.js`] }),
    runtime_json: JSON.stringify({ touched_paths: [`${sourceRoot}/work/b.js`], progress: [] }),
    generation: 1,
    hide_at: '',
  });
  core.close();

  write(path.join(sourceRoot, 'live-data', 'state.json'), '{ "ok": true }\n');
  write(path.join(sourceRoot, 'mcp-gateway.json'), `${JSON.stringify({ mcpServers: { [LEGACY.spellings[11]]: { command: 'node', cwd: `${sourceRoot}/bin` } } })}\n`);
  write(path.join(sourceRoot, '.machine-id'), 'machine-1\n');
  write(path.join(sourceRoot, 'logs', 'ctm.log'), 'skip me\n');
  write(path.join(dataDir, 'memda.pid'), '2147483646\n');
  fs.mkdirSync(path.join(dataDir, 'relay'), { recursive: true });
  fs.symlinkSync('memda.pid', path.join(dataDir, 'relay', 'pid-alias'));
  if (unclassified) write(path.join(dataDir, 'weird-thing.bin'), 'nobody classified me\n');
  return { base, sourceHome, sourceRoot, dataDir, machineHome };
}

const rehearsalRows = (file) => {
  const db = new DatabaseSync(file, { readOnly: true });
  const out = db.prepare('SELECT ctm_session_id, agent, report_path FROM worker_sessions').all().map((row) => ({ ...row }));
  db.close();
  return out;
};

test('rehearse: copy, sandbox apply and verify, writing only inside the scratch dir', async (t) => {
  const f = syntheticHome(t);
  const scratch = path.join(f.base, 'scratch');
  const before = treeState(f.sourceRoot);

  const result = await runMigrate({ verb: 'rehearse', from: f.sourceRoot, scratch, keep: true, homedir: f.machineHome, log: () => {} });

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(result.verb, 'rehearse');
  assert.equal(result.rehearse.source, f.sourceRoot);
  assert.equal(result.rehearse.scratch, scratch);
  assert.equal(result.rehearse.home, path.join(scratch, 'home'));
  assert.equal(result.rehearse.scratchKept, true);

  // 1. the copy: a database snapshot, the plain files, the symlink recorded and not followed.
  assert.equal(result.rehearse.copy.dbs, 1);
  assert.equal(result.rehearse.copy.files, 3, JSON.stringify(result.rehearse.copy));
  assert.equal(result.rehearse.copy.symlinks, 1);
  const copyRoot = path.join(scratch, 'source', LEGACY.homeDirName);
  assert.deepEqual(rehearsalRows(path.join(copyRoot, 'data', 'core.db')), rehearsalRows(path.join(f.dataDir, 'core.db')));
  assert.equal(fs.readlinkSync(path.join(copyRoot, 'data', 'relay', 'pid-alias')), 'memda.pid', 'the symlink is carried as a link, never followed');
  assert.equal(fs.existsSync(path.join(scratch, 'source', MANIFEST_NAME)), true);

  // 2. the apply: the whole journaled sequence, sandboxed, into a scratch HOME.
  assert.equal(result.rehearse.apply.ok, true);
  assert.equal(result.rehearse.apply.exitCode, 0);
  assert.equal(result.rehearse.apply.dbs, 1);
  // The journaled steps, in order. (preflight and census are reported on the run itself, before the
  // journal exists -- the same split the migrator's own `--status` prints; `set-aside` is absent for the
  // same reason plus one more: nothing was set aside here, so the step is not recorded at all.)
  // `quiesce` is journaled FIRST: the legacy stop runs BEFORE the snapshot, and under
  // --Sandbox the stop is recorded, not executed. `verify-files` follows the file step.
  assert.deepEqual(result.rehearse.apply.steps, [
    'quiesce=done', 'snapshot=done', 'transform-dbs=done', 'verify-dbs=done', 'transform-files=done',
    'verify-files=done', 'integrations=done', 'service=done', 'done=done',
  ]);
  const targetRoot = path.join(scratch, 'home', CURRENT.homeDirName);
  assert.equal(fs.existsSync(path.join(targetRoot, 'migrated-from.json')), true);
  assert.deepEqual(rehearsalRows(path.join(targetRoot, 'data', 'core.db')).map((row) => row.ctm_session_id), ['s1']);

  // 3. the verify, re-run by the rehearsal over the migrated copy.
  assert.deepEqual(result.rehearse.verify, { ok: true, mismatches: 0, dbs: 1 });

  // 4. the receipt, written into the scratch dir and returned on the run. A clean rehearsal
  //    is `go: true` with every count 0, tied to this exact migrator code by its own hash.
  const receipt = result.rehearse.receipt;
  assert.equal(result.rehearse.receiptFile, path.join(scratch, RECEIPT_NAME));
  assert.deepEqual(JSON.parse(fs.readFileSync(result.rehearse.receiptFile, 'utf8')), receipt);
  assert.equal(receipt.schema, 1);
  assert.equal(receipt.go, true, JSON.stringify(receipt.failed));
  assert.deepEqual(receipt.failed, []);
  assert.deepEqual(Object.entries(receipt.counts).filter(([, value]) => value !== 0), [], JSON.stringify(receipt.counts));
  assert.equal(receipt.sourceUnchanged, true);
  assert.equal(receipt.migrator.sha256, migratorSourceHash());
  // Counts, names and RELATIVE paths only: the source root is the receipt's own zero point.
  assert.equal(receipt.source.root, '.');
  assert.equal(receipt.source.brain.path, path.join('data', LEGACY.brainDbFile).split(path.sep).join('/'));
  assert.equal(receipt.source.brain.resolvedFrom, 'default');
  assert.equal(JSON.stringify(receipt).includes(f.base), false, 'no absolute fixture path in the receipt');

  // The rule the verb exists for: the home it read is byte-identical, and the machine's HOME is
  // untouched (it was never even created).
  assert.equal(result.rehearse.sourceUnchanged, true);
  assert.deepEqual(treeState(f.sourceRoot), before, 'the source home is untouched');
  assert.equal(fs.existsSync(f.machineHome), false, 'the real HOME was never written to');
});

test('rehearse: a clean run deletes its scratch dir unless --keep is given', async (t) => {
  const f = syntheticHome(t);
  const scratch = path.join(f.base, 'scratch');
  const result = await runMigrate({ verb: 'rehearse', from: f.sourceRoot, scratch, homedir: f.machineHome, log: () => {} });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.rehearse.scratchKept, false);
  assert.equal(fs.existsSync(scratch), false, 'the scratch tree is removed after a clean run');
});

test('rehearse: a refusal at the census keeps the scratch dir and reports the apply exit code', async (t) => {
  const f = syntheticHome(t, { unclassified: true });
  const scratch = path.join(f.base, 'scratch');
  const result = await runMigrate({ verb: 'rehearse', from: f.sourceRoot, scratch, homedir: f.machineHome, log: () => {} });
  assert.equal(result.exitCode, 1);
  assert.equal(result.ok, false);
  assert.match(result.refusals.join('\n'), /unclassified data entry weird-thing\.bin/);
  assert.equal(result.rehearse.scratchKept, true, 'what failed is still on disk');
  assert.equal(fs.existsSync(path.join(scratch, 'source', MANIFEST_NAME)), true);
  // The receipt records the refusal and says `go: false` for it, and it is kept
  // with the scratch dir so the runbook can read what failed.
  assert.equal(result.rehearse.receipt.go, false);
  assert.equal(result.rehearse.receipt.counts.filesUnclassified, 1);
  assert.ok(result.rehearse.receipt.failed.includes('filesUnclassified'), JSON.stringify(result.rehearse.receipt.failed));
  assert.equal(fs.existsSync(path.join(scratch, RECEIPT_NAME)), true);
});

test('rehearse: refuses the real HOME as its target, and refuses a target outside the scratch dir', async (t) => {
  const f = syntheticHome(t);
  const scratch = path.join(f.base, 'scratch');

  const realHome = await runMigrate({ verb: 'rehearse', from: f.sourceRoot, home: f.machineHome, scratch, homedir: f.machineHome, log: () => {} });
  assert.equal(realHome.exitCode, 2);
  assert.match(realHome.refusals.join('\n'), /--home is your real HOME/);
  assert.equal(fs.existsSync(scratch), false, 'a refusal writes nothing');
  assert.equal(fs.existsSync(f.machineHome), false);

  const outside = await runMigrate({ verb: 'rehearse', from: f.sourceRoot, home: path.join(f.base, 'elsewhere'), scratch, homedir: f.machineHome, log: () => {} });
  assert.equal(outside.exitCode, 2);
  assert.match(outside.refusals.join('\n'), /outside its scratch dir/);
  assert.equal(fs.existsSync(scratch), false, 'a refusal writes nothing');
  assert.equal(fs.existsSync(path.join(f.base, 'elsewhere')), false);

  // A target INSIDE the scratch dir is what the default already is: the same run succeeds with it.
  const inside = await runMigrate({ verb: 'rehearse', from: f.sourceRoot, home: path.join(scratch, 'home'), scratch, keep: true, homedir: f.machineHome, log: () => {} });
  assert.equal(inside.exitCode, 0, JSON.stringify(inside.refusals));
});

test('rehearse: refuses a scratch dir that contains the real HOME, or that overlaps the home it reads', async (t) => {
  const f = syntheticHome(t);
  const base = path.join(f.base, 'scratch');

  const containsHome = await runMigrate({ verb: 'rehearse', from: f.sourceRoot, scratch: f.machineHome, homedir: f.machineHome, log: () => {} });
  assert.equal(containsHome.exitCode, 2);
  assert.match(containsHome.refusals.join('\n'), /contains your HOME/);
  assert.equal(fs.existsSync(f.machineHome), false, 'a refusal writes nothing');

  const root = await runMigrate({ verb: 'rehearse', from: f.sourceRoot, scratch: '/', homedir: f.machineHome, log: () => {} });
  assert.equal(root.exitCode, 2);
  assert.match(root.refusals.join('\n'), /must not be a filesystem root/);

  const overlaps = await runMigrate({ verb: 'rehearse', from: f.sourceRoot, scratch: path.join(f.sourceRoot, 'scratch'), homedir: f.machineHome, log: () => {} });
  assert.equal(overlaps.exitCode, 2);
  assert.match(overlaps.refusals.join('\n'), /inside one another/);
  assert.equal(fs.existsSync(path.join(f.sourceRoot, 'scratch')), false, 'a refusal writes nothing');

  // A scratch dir that is not empty is refused too: a rehearsal must not reuse another run's tree.
  fs.mkdirSync(base, { recursive: true });
  fs.writeFileSync(path.join(base, 'leftover'), 'x\n');
  const reused = await runMigrate({ verb: 'rehearse', from: f.sourceRoot, scratch: base, homedir: f.machineHome, log: () => {} });
  assert.equal(reused.exitCode, 2);
  assert.match(reused.refusals.join('\n'), /not empty/);
});

test('rehearse: refuses --from that is not a legacy home, and a malformed --path-alias pair', async (t) => {
  const f = syntheticHome(t);
  const scratch = path.join(f.base, 'scratch');

  const notAHome = await runMigrate({ verb: 'rehearse', from: f.sourceHome, scratch, homedir: f.machineHome, log: () => {} });
  assert.equal(notAHome.exitCode, 2);
  assert.match(notAHome.refusals.join('\n'), new RegExp(`must be a "${LEGACY.homeDirName}" install home`));

  const missing = await runMigrate({ verb: 'rehearse', scrape: null, scratch, homedir: f.machineHome, log: () => {} });
  assert.equal(missing.exitCode, 2);
  assert.match(missing.refusals.join('\n'), /--from is required/);

  const malformed = await runMigrate({ verb: 'rehearse', from: f.sourceRoot, scratch, pathAliases: ['nope'], homedir: f.machineHome, log: () => {} });
  assert.equal(malformed.exitCode, 2);
  assert.match(malformed.refusals.join('\n'), /--path-alias/);
  assert.equal(fs.existsSync(scratch), false, 'a refusal writes nothing');
});

// ---------------------------------------------------------------------------------------------
// inside the rehearsal ("Rehearse": "the layout resolution must hold inside
// it"). The fixture below is the real-shaped home the review found broken: the brain
// lives in `live-data/` — where the legacy service's env points — and `data/memda-brain.db` is a
// 0-byte leftover. A rehearsal that ignores the layout migrates the leftover and reports success.
// ---------------------------------------------------------------------------------------------

const BRAIN_FILE = LEGACY.brainDbFile;
const BRAIN_IDENTITY = LEGACY.brainIdentityFile; // read from the BRAIN dir
const BRAIN_TABLE = 'brain_local_seq'; // the manifest's own simple brain table (two `plain` columns)
const BRAIN_ROWS = 4;

// <base>/alice            the fixture HOME (`homedir`: where the unit below is discovered)
// <base>/alice/.memda     the legacy install home (--from)
//   live-data/            the brain dir the legacy service env points at (the non-empty brain)
//   data/memda-brain.db  the 0-byte leftover
function layoutHome(t) {
  const base = tmpDir(t, 'migrate-rehearse-layout-');
  const fixtureHome = path.join(base, 'alice');
  const sourceRoot = path.join(fixtureHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  const liveData = path.join(sourceRoot, 'live-data');
  fs.mkdirSync(liveData, { recursive: true });

  const brainFile = path.join(liveData, BRAIN_FILE);
  const db = new DatabaseSync(brainFile);
  db.exec(`CREATE TABLE "${BRAIN_TABLE}" (id TEXT, next_seq INTEGER)`);
  const insert = db.prepare(`INSERT INTO "${BRAIN_TABLE}" (id, next_seq) VALUES (?, ?)`);
  for (let i = 0; i < BRAIN_ROWS; i += 1) insert.run(`row-${i}`, i);
  db.close();
  write(path.join(liveData, 'state.json'), '{ "ok": true }\n');
  // The brain identity file lives BESIDE the brain in live-data, never in data/.
  write(path.join(liveData, BRAIN_IDENTITY), `${JSON.stringify({ instanceId: `${LEGACY.identityPrefix}fixture`, createdAt: '2026-01-01T00:00:00Z' })}\n`);
  write(path.join(dataDir, BRAIN_FILE), ''); // the 0-byte leftover the run must NOT convert

  // The legacy service definition: a systemd user unit whose EnvironmentFile names a fixture .env
  // that points the brain dir at live-data, exactly as the real installs do.
  const serviceEnv = path.join(fixtureHome, 'service.env');
  write(serviceEnv, `${LEGACY.brainDataDirEnv}=${liveData}\n`);
  write(path.join(fixtureHome, '.config', 'systemd', 'user', LEGACY.serviceUnit), [
    '[Unit]',
    'Description=fixture legacy ctm',
    '',
    '[Service]',
    `EnvironmentFile=${serviceEnv}`,
    'Restart=on-failure',
    '',
  ].join('\n'));
  return { base, fixtureHome, sourceRoot, dataDir, liveData, brainFile, serviceEnv };
}

const countBrainRows = (file) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(`SELECT COUNT(*) AS n FROM "${BRAIN_TABLE}"`).get().n;
  } finally {
    db.close();
  }
};

test('rehearse: resolves the REAL source layout, so it rehearses the live-data brain and carries the 0-byte leftover', async (t) => {
  const f = layoutHome(t);
  const scratch = path.join(f.base, 'scratch');
  const digestBefore = treeDigest(f.sourceRoot);

  const result = await runMigrate({
    verb: 'rehearse', from: f.sourceRoot, scratch, keep: true, homedir: f.fixtureHome, platform: 'linux', log: () => {},
  });

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.ok, true, JSON.stringify(result.refusals));

  // the receipt material: the brain the REAL source resolved to, and how it was found.
  assert.equal(result.rehearse.brain.path, f.brainFile);
  assert.ok(result.rehearse.brain.path.endsWith(path.join('live-data', BRAIN_FILE)), result.rehearse.brain.path);
  assert.equal(result.rehearse.brain.resolvedFrom, 'unit-env-file');
  assert.deepEqual(result.rehearse.brain.carried, [path.join(f.dataDir, BRAIN_FILE)], 'the 0-byte leftover is carried');

  // The receipt names that same brain RELATIVE to the source root, names the resolution, and
  // carries the per-table row counts of the brain the run actually migrated.
  const receipt = result.rehearse.receipt;
  assert.equal(receipt.go, true, JSON.stringify(receipt.failed));
  assert.equal(receipt.source.brain.path, path.join('live-data', BRAIN_FILE).split(path.sep).join('/'));
  assert.equal(receipt.source.brain.resolvedFrom, 'unit-env-file');
  assert.deepEqual(receipt.source.brain.carried, [path.join('data', BRAIN_FILE).split(path.sep).join('/')]);
  assert.equal(receipt.brain.file, createMaps().mapName(BRAIN_FILE));
  assert.deepEqual(receipt.brain.tables[BRAIN_TABLE], { source: BRAIN_ROWS, target: BRAIN_ROWS });

  // The migrated TARGET brain holds the fixture's rows: the 0-byte leftover was not the brain.
  assert.equal(result.rehearse.verify.ok, true, JSON.stringify(result.rehearse.verify));
  assert.equal(result.rehearse.verify.dbs, 1);
  const targetRoot = path.join(scratch, 'home', CURRENT.homeDirName);
  const targetBrain = path.join(targetRoot, 'data', createMaps().mapName(BRAIN_FILE));
  assert.equal(fs.existsSync(targetBrain), true, `the brain was not migrated to ${targetBrain}`);
  assert.equal(countBrainRows(targetBrain), BRAIN_ROWS);
  // ... and the leftover was archived, never written over it or into the data dir.
  const carriedFile = path.join(targetRoot, 'legacy-archive', 'data', createMaps().mapName(BRAIN_FILE));
  assert.equal(fs.existsSync(`${targetBrain}.carried`), false, 'nothing unconverted sits beside the migrated brain');
  assert.equal(fs.existsSync(carriedFile), true, `the carried leftover is at ${carriedFile}`);
  assert.equal(fs.statSync(carriedFile).size, 0);

  // The rule the verb exists for: the home it read is byte-identical afterwards.
  assert.equal(result.rehearse.sourceUnchanged, true);
  assert.equal(treeDigest(f.sourceRoot), digestBefore, 'the source tree digest is unchanged');
});

test('rehearse: a brain dir set only in the --legacy-source .env is rehearsed too (no unit, no plist)', async (t) => {
  const f = layoutHome(t);
  // No service definition at all: the only place that names live-data is the legacy checkout's .env.
  fs.rmSync(path.join(f.fixtureHome, '.config'), { recursive: true, force: true });
  const legacySource = path.join(f.base, 'legacy-checkout');
  write(path.join(legacySource, '.env'), `${LEGACY.brainDataDirEnv}=${f.liveData}\n`);
  const scratch = path.join(f.base, 'scratch');

  const result = await runMigrate({
    verb: 'rehearse', from: f.sourceRoot, scratch, homedir: f.fixtureHome, platform: 'linux', legacySource, log: () => {},
  });
  assert.equal(result.rehearse.brain && result.rehearse.brain.path, f.brainFile, JSON.stringify(result.refusals));
  assert.equal(result.rehearse.brain.resolvedFrom, 'repo-env');
});

test('rehearse: refuses a real layout that resolves outside --from, before anything is copied', async (t) => {
  const f = layoutHome(t);
  const scratch = path.join(f.base, 'scratch');
  const outside = path.join(f.base, 'elsewhere');
  fs.mkdirSync(outside, { recursive: true });
  write(f.serviceEnv, `${LEGACY.brainDataDirEnv}=${outside}\n`);

  const result = await runMigrate({
    verb: 'rehearse', from: f.sourceRoot, scratch, homedir: f.fixtureHome, platform: 'linux', log: () => {},
  });
  assert.equal(result.exitCode, 2, result.refusals.join('; '));
  assert.match(result.refusals.join('\n'), /outside --from/);
  assert.equal(fs.existsSync(scratch), false, 'a refusal writes nothing');
});

// ---------------------------------------------------------------------------------------------
// The service down-check: three independent readings (port, process, supervisor) so that "CTM is
// stopped" is not one probe's opinion. The exec and the port probe are injected: nothing here contacts
// a port, runs launchctl/systemctl or looks at a real pid.
// ---------------------------------------------------------------------------------------------

test('serviceDownProbe: down only when the port, the process and the supervisor all agree', () => {
  const exec = (stdout, status = 0) => () => ({ status, stdout, stderr: '' });

  // Nothing answers, the pid is gone, launchd does not report the job: down.
  assert.equal(serviceDownProbe({ label: 'com.example.server', port: 3456, pid: 4242, platform: 'darwin', uid: 501, exec: exec('', 1), isAlive: () => false, portOpen: () => false }).down, true);
  // Any single reading still up is enough to refuse the claim.
  assert.equal(serviceDownProbe({ label: 'com.example.server', port: 3456, exec: exec('', 1), isAlive: () => false, portOpen: () => true }).down, false);
  assert.equal(serviceDownProbe({ label: 'com.example.server', port: 3456, pid: 4242, exec: exec('', 1), isAlive: () => true, portOpen: () => false }).down, false);
  const loaded = serviceDownProbe({ label: 'com.example.server', port: 3456, platform: 'darwin', uid: 501, exec: exec('{\n\tstate = running\n}', 0), isAlive: () => false, portOpen: () => false });
  assert.equal(loaded.down, false);
  assert.equal(loaded.supervisor.running, true);
  // A job launchd reports as loaded but exited is not running.
  const exited = serviceDownProbe({ label: 'com.example.server', port: 3456, platform: 'darwin', uid: 501, exec: exec('{\n\tstate = exited\n}', 0), isAlive: () => false, portOpen: () => false });
  assert.equal(exited.supervisor.running, false);
  assert.equal(exited.down, true);
  // Linux: systemd is asked with `is-active`, and only the literal answer counts.
  const linux = serviceDownProbe({ unit: 'ctm.service', port: 3456, platform: 'linux', exec: exec('inactive\n'), isAlive: () => false, portOpen: () => false });
  assert.deepEqual(linux.supervisor.command, { file: 'systemctl', args: ['--user', 'is-active', 'ctm.service'] });
  assert.equal(linux.down, true);
  // No label at all: the supervisor reading is unknown, so only port and process decide.
  const unlabeled = serviceDownProbe({ port: 3456, exec: exec('', 0), isAlive: () => false, portOpen: () => false });
  assert.equal(unlabeled.supervisor.running, null);
  assert.equal(unlabeled.down, true);
});

// ---- The receipt hash covers everything the migrate and switch verbs execute ----------------
// The old hash covered only `packages/installer/lib/migrate/*`,
// so a receipt from older cut-over or shared code still "matched". The hash is now over the COMPUTED
// require closure of the two entrypoints (`migrate/index.js`, `cutover/switch.js`) unioned with every
// `migrate/*.json`, plus the installer version -- see migratorClosure/migratorSourceHash in receipt.js.

// Copy the closure (and the migrate/*.json data maps) into a temp tree that keeps each file's path
// relative to the packages root, so the walk in the copy resolves exactly as it does in the real tree
// (either layout). Also copy one installer lib file that is NOT in the closure, to prove editing it
// changes nothing. The copy's lib dir is the module's own lib dir re-based onto the copy.
function copyClosureToTemp(t) {
  const base = tmpDir(t, 'receipt-closure-');
  const copy = (absoluteFile) => {
    const dest = path.join(base, path.relative(PACKAGES_ROOT, absoluteFile));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(absoluteFile, dest);
  };
  for (const file of migratorClosure().files) copy(file);
  for (const name of fs.readdirSync(MIGRATE_DIR).filter((entry) => entry.endsWith('.json'))) copy(path.join(MIGRATE_DIR, name));
  copy(path.join(RECEIPT_LIB, 'tar-members.js')); // outside the closure (nothing requires it)
  const libDir = path.join(base, LIB_REL);
  fs.mkdirSync(path.join(libDir, '..', 'tests'), { recursive: true });
  return { base, libDir };
}

test('migratorClosure() on the real tree is the require closure of both entrypoints', () => {
  const closure = migratorClosure();
  // The floor is the file count measured by hand (most under packages/installer/lib, the rest outside); it is a
  // floor, never an equality, so a new import only ever grows the closure.
  assert.ok(closure.files.length >= 74, `closure has ${closure.files.length} files, expected >= 74`);
  const rel = (file) => posix(path.relative(PACKAGES_ROOT, file));
  const members = new Set(closure.files.map(rel));
  // The members measured by hand must all be present -- by construction, not by a hand list:
  // the two entrypoints, the cut-over's packages/installer/lib siblings, and the cross-boundary shared/ctm code.
  for (const member of [
    ...['migrate/index.js', 'cutover/switch.js', 'brand.js', 'doctor.js', 'layout.js', 'mcp-registrations.js',
      'plugins.js', 'release-identity.js', 'service-exec.js', 'service-unit.js', 'service.js'].map(libMember),
    ...['platform/links.js', 'platform/fs-replace.js', 'public-runtime.js', 'release-runtime-policy.json',
      'network/egress-proxy.js'].map((sub) => pkgMember('shared', sub)),
    pkgMember('ctm', 'lib/env-file-path.js'),
  ]) {
    assert.ok(members.has(member), `${member} must be in the closure`);
  }
  // The non-literal `require` sites inside the closure are the DECLARED run-time seams -- each
  // marked `// pack-closure: runtime-require` above the call, the same marker lib/package-closure.js
  // reads. A member reached ONLY through an UNMARKED dynamic require would be invisible to the walk, so
  // `nonLiteral` must stay empty; the seams themselves are pinned by name. Each SITE's line number is
  // read from the source, so a comment above it never reds this case.
  const seamLine = (rel, needle) => {
    const lines = fs.readFileSync(path.join(RECEIPT_LIB, rel), 'utf8').split('\n');
    return lines.findIndex((line) => line.includes(needle)) + 1;
  };
  const engineLine = seamLine('plugins.js', 'return require(candidate)');
  assert.ok(engineLine > 0, 'plugins.js still has its `return require(candidate)` site');
  const hostLine = seamLine('doctor.js', 'require(candidate)');
  assert.ok(hostLine > 0, 'doctor.js still has its `require(candidate)` site');
  assert.deepEqual(closure.runtimeSeams, [`doctor.js:${hostLine}`, `plugins.js:${engineLine}`],
    'plugins.js require(candidate) (the installed core\'s plugin engine) and doctor.js require(candidate) '
    + '(the installed core\'s plugin host) are the CORE\'s code, loaded from the layout\'s own source '
    + 'directory, deliberately not static requires -- so they are not part of the migrator closure the hash '
    + 'certifies, and each carries the runtime-require marker');
  assert.deepEqual(closure.nonLiteral, [],
    'an UNMARKED non-literal require inside the closure is a test failure to be justified -- never a silent omission');
});

test('any closure member (or the version) moves the hash; a non-member does not', (t) => {
  const { base, libDir } = copyClosureToTemp(t);
  const baseHash = migratorSourceHash({ libDir });
  assert.equal(typeof baseHash, 'string');
  assert.equal(baseHash.length, 64);
  assert.equal(baseHash, migratorSourceHash({ libDir }), 'the hash is deterministic');
  assert.equal(migratorClosure({ libDir }).files.length, migratorClosure().files.length,
    'the temp copy resolves to the same closure shape as the real tree');

  // Each of these IS in the closure, so a one-byte change to it moves the hash. switch.js and
  // layout.js/service-exec.js are the cut-over code the old hash never covered; the packages/shared/platform
  // member and the migrate/*.json are the cross-boundary code and the data maps it reads.
  for (const member of [
    libMember('cutover/switch.js'),
    libMember('layout.js'),
    libMember('service-exec.js'),
    pkgMember('shared', 'platform/links.js'),
    pkgMember('ctm', 'lib/env-file-path.js'),
    libMember('migrate/column-classes.json'),
  ]) {
    const file = path.join(base, member);
    const before = fs.readFileSync(file);
    fs.writeFileSync(file, Buffer.concat([before, Buffer.from('\n// wp-4: one byte more\n')]));
    assert.notEqual(migratorSourceHash({ libDir }), baseHash, `editing ${member} must move the hash`);
    fs.writeFileSync(file, before);
  }
  assert.equal(migratorSourceHash({ libDir }), baseHash, 'restoring every member restores the hash');
  // The version is an input too: the same bytes under a different version are a different code identity.
  assert.notEqual(migratorSourceHash({ libDir, version: `${JSON.parse(fs.readFileSync(path.join(INSTALLER_DIR, 'package.json'), 'utf8')).version}-next` }), baseHash);

  // A test file and an packages/installer/lib file OUTSIDE the closure change nothing (the old hash
  // covered every migrate/*.js, so a test-only edit must not read as a migrator change).
  fs.writeFileSync(path.join(libDir, '..', 'tests', 'new.test.js'), '// a test, not migrator code\n');
  fs.appendFileSync(path.join(libDir, 'tar-members.js'), '\n// out of the closure\n');
  assert.equal(migratorSourceHash({ libDir }), baseHash, 'a test file or an out-of-closure lib file is not hashed');
});

test('an unreadable input hashes to null; currentMigrator and its callers take libDir', (t) => {
  // A directory the walk cannot read at all: never a hash, so a receipt can never match it.
  assert.equal(migratorSourceHash({ libDir: path.join(tmpDir(t, 'receipt-nope-'), LIB_REL) }), null);

  // One closure member that cannot be read: any input read failure is null, never a silently smaller
  // hash over the files that happened to be readable.
  const { libDir } = copyClosureToTemp(t);
  const victim = path.join(libDir, 'migrate', 'index.js');
  const failing = Object.create(fs);
  failing.readFileSync = (file, ...rest) => {
    if (String(file) === victim) {
      const error = new Error('EACCES: permission denied');
      error.code = 'EACCES';
      throw error;
    }
    return fs.readFileSync(file, ...rest);
  };
  assert.equal(migratorSourceHash({ libDir, fs: failing }), null);

  // currentMigrator reports the installer package/version and the same hash, reading libDir (not the
  // removed `dir` option) for the closure.
  const pkg = JSON.parse(fs.readFileSync(path.join(INSTALLER_DIR, 'package.json'), 'utf8'));
  const migrator = currentMigrator({ libDir });
  assert.equal(migrator.package, pkg.name);
  assert.equal(migrator.version, pkg.version);
  assert.equal(migrator.sha256, migratorSourceHash({ libDir }));
  assert.equal(migrator.sha256, migratorSourceHash()); // the real tree and its temp copy share a hash
});

// The export rewrites every cross-package relative require into a package
// specifier (`'../../shared/x'` -> `'@memda/shared/x'`, `'../../ctm/lib/y'` ->
// `'@memda/ctm/lib/y'`), so a walk that followed relative specifiers only silently dropped every shared
// and CTM file from the export's closure. The closure must cover the same file set in both layouts.

// One fixture tree in the given layout: `root` is the packages root, `dirs` the package directory names.
// `spec(pkg, sub, fromDepth)` writes the specifier the layout uses for a cross-package edge.
// Fixture paths are joined from segments, never written as one `packages/installer/lib...` literal: the export
// rewrites path literals that name a tools tree path into the destination layout, which would move the
// fixture's own files.
const seg = (...parts) => parts.join('/');

function writeLayoutFixture(root, { ctmDir, crossPackage }) {
  const write = (rel, text) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  write(seg('installer', 'lib', 'migrate', 'index.js'), `require('./local');\nrequire(${crossPackage('shared', 'top', 3)});\n`);
  write(seg('installer', 'lib', 'migrate', 'local.js'), '// an installer-local member\n');
  write(seg('installer', 'lib', 'migrate', 'data.json'), '{}\n');
  write(seg('installer', 'lib', 'cutover', 'switch.js'), `const { x } = require(${crossPackage('ctm', 'lib/env', 3)});\n`);
  write(seg('installer', 'lib', 'not-a-member.js'), '// nothing requires this\n');
  // shared -> ctm, one hop further: the walk follows package edges transitively.
  write(seg('shared', 'top.js'), `require('./platform/inner');\nrequire(${crossPackage('ctm', 'lib/deep.json', 1)});\n`);
  write(seg('shared', 'platform', 'inner.js'), '// a shared member reached by a relative edge inside shared\n');
  write(seg(ctmDir, 'lib', 'env.js'), '// a ctm member\n');
  write(seg(ctmDir, 'lib', 'deep.json'), '{}\n');
  return path.join(root, 'installer', 'lib');
}

test('example-review: migratorClosure follows @memda/shared and @memda/ctm, so both layouts close over the same files', (t) => {
  const base = tmpDir(t, 'receipt-layouts-');
  const ctmTools = PACKAGE_DIRS.ctm[PACKAGE_DIRS.ctm.length - 1]; // the tools directory name
  const ctmExport = PACKAGE_DIRS.ctm[0]; // the export directory name
  assert.notEqual(ctmTools, ctmExport, 'the two layouts name the ctm package directory differently');
  const toolsRoot = path.join(base, 'tools');
  const exportRoot = path.join(base, 'oss', 'packages');
  const dirOf = { shared: 'shared', ctm: ctmTools };
  const toolsLib = writeLayoutFixture(toolsRoot, {
    ctmDir: ctmTools,
    crossPackage: (pkg, sub, depth) => `'${'../'.repeat(depth)}${dirOf[pkg]}/${sub}'`,
  });
  const exportLib = writeLayoutFixture(exportRoot, {
    ctmDir: ctmExport,
    crossPackage: (pkg, sub) => `'@memda/${pkg}/${sub}'`,
  });

  const toolsClosure = migratorClosure({ libDir: toolsLib });
  const exportClosure = migratorClosure({ libDir: exportLib });
  // One name per layout-independent member: the ctm package directory reads as `ctm` in both.
  const canonical = (root, files, ctmDir) => files
    .map((file) => posix(path.relative(root, file)).replace(new RegExp(`^${ctmDir}/`), 'ctm/'));
  const toolsSet = canonical(toolsRoot, toolsClosure.files, ctmTools);
  const exportSet = canonical(exportRoot, exportClosure.files, ctmExport);
  assert.deepEqual(exportSet, toolsSet, 'the export layout closes over exactly the tools layout\'s files');
  assert.deepEqual(toolsSet, [
    seg('ctm', 'lib', 'deep.json'), seg('ctm', 'lib', 'env.js'),
    seg('installer', 'lib', 'cutover', 'switch.js'), seg('installer', 'lib', 'migrate', 'index.js'),
    seg('installer', 'lib', 'migrate', 'local.js'), seg('shared', 'platform', 'inner.js'), seg('shared', 'top.js'),
  ]);
  assert.deepEqual(exportClosure.unresolved, []);
  assert.deepEqual(exportClosure.nonLiteral, []);
  // A ctm member edit moves the export-layout hash: the package-specifier edge is certified, not just walked.
  const exportHash = migratorSourceHash({ libDir: exportLib, version: '1.0.0' });
  assert.equal(typeof exportHash, 'string');
  fs.appendFileSync(path.join(exportRoot, ctmExport, 'lib', 'env.js'), '// one byte more\n');
  assert.notEqual(migratorSourceHash({ libDir: exportLib, version: '1.0.0' }), exportHash);

  // A package specifier that resolves to no file is named, and the hash refuses (null) rather than
  // certifying a closure that silently lost an edge.
  // Assembled, so the export's own dev-loop check (every @scope specifier in the tree must resolve) does
  // not read this deliberately dangling fixture specifier as a real require of the test file.
  const gone = ['@memda', 'shared', 'gone'].join('/');
  fs.appendFileSync(path.join(exportLib, 'migrate', 'local.js'), `require('${gone}');\n`);
  const broken = migratorClosure({ libDir: exportLib });
  assert.deepEqual(broken.unresolved, [`migrate/local.js:2 ${gone}`]);
  assert.equal(migratorSourceHash({ libDir: exportLib, version: '1.0.0' }), null);
});

test('example-review: the real closure holds shared and ctm files and leaves no package edge unresolved', () => {
  const closure = migratorClosure();
  assert.deepEqual(closure.unresolved, [], 'every @memda/<package> specifier in the closure resolves');
  const under = (pkg) => {
    const dir = path.join(PACKAGES_ROOT, packageDirIn(PACKAGES_ROOT, pkg)) + path.sep;
    return closure.files.filter((file) => file.startsWith(dir));
  };
  // Floors measured in the tools layout (17 shared, 3 ctm files); the same set must be
  // reached in the export, where every one of these edges is a `@memda/...` specifier.
  assert.ok(under('shared').length >= 17, `closure has ${under('shared').length} shared files, expected >= 17`);
  assert.ok(under('ctm').length >= 3, `closure has ${under('ctm').length} ctm files, expected >= 3`);
  assert.ok(closure.files.includes(path.join(PACKAGES_ROOT, pkgMember('shared', 'public-runtime.js'))));
  assert.ok(closure.files.includes(path.join(PACKAGES_ROOT, pkgMember('ctm', 'lib/env-file-path.js'))));
});

// example-review nit (a): a `@memda/<pkg>/<subpath>` whose subpath walks OUT of the package's own
// directory (`path.join(root, dir)`) must be unresolvable -- otherwise a specifier like
// `@memda/shared/../outside/secret.js` resolves to a real file outside the package and the walk
// returns it as a closure member. Containment is per layout, and an escaping subpath is reported in
// `unresolved` (so migratorSourceHash refuses with null) exactly like an unknown package.
test('example-review: a @memda specifier whose subpath escapes the package directory is unresolved, never a closure member', (t) => {
  const base = tmpDir(t, 'receipt-escape-');
  const lib = path.join(base, 'installer', 'lib');
  // Assembled, so the export's own dev-loop check (every @scope specifier in the tree must resolve)
  // does not read this deliberately escaping fixture specifier as a real require of the test file.
  const escaping = ['@memda', 'shared', '..', 'outside', 'secret.js'].join('/');
  const inside = ['@memda', 'shared', 'inside.js'].join('/');
  write(path.join(lib, 'migrate', 'index.js'), `require(${JSON.stringify(inside)});\nrequire(${JSON.stringify(escaping)});\n`);
  write(path.join(lib, 'migrate', 'data.json'), '{}\n');
  write(path.join(lib, 'cutover', 'switch.js'), '// nothing required here\n');
  // The escaping subpath names a REAL file, just outside the shared package directory: only the
  // containment check stops it becoming a closure member.
  const escapedTarget = path.join(base, 'outside', 'secret.js');
  write(escapedTarget, '// outside the shared package directory\n');
  write(path.join(base, 'shared', 'inside.js'), '// a real shared member\n');

  const closure = migratorClosure({ libDir: lib });
  // The target exists and a specifier that STAYS inside the package dir resolves, so the walk is
  // working and the refusal below is the containment check, not a missing file.
  assert.ok(fs.existsSync(escapedTarget), 'the escaping target exists');
  assert.ok(closure.files.includes(path.join(base, 'shared', 'inside.js')), 'a member inside the package dir still resolves');
  // The escaping specifier is unresolved and its target is never a closure member.
  assert.deepEqual(closure.unresolved, [`migrate/index.js:2 ${escaping}`]);
  assert.equal(closure.files.includes(escapedTarget), false, 'a subpath that escapes the package dir is never a closure member');
  // An unresolved package edge means migratorSourceHash refuses with null.
  assert.equal(migratorSourceHash({ libDir: lib }), null);
});
