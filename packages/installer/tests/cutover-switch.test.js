'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The per-machine switch driver (packages/installer/lib/cutover/switch.js). Everything runs against
// a temp HOME with injected exec/run/httpGet/migrate, and the sandbox guard is proven in both
// directions; no systemctl/launchctl, no real service, no real port.
//
// The switch also carries the legacy brain choice: `switch --brain-source <path>` names it, and a staged
// switch defaults to the brain its stage recorded (state.json `dbs[<brain file>].baseSnap`).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');

// The legacy .env is seeded in the LEGACY spelling, from brand.js LEGACY (the export keeps it). A literal
// would be renamed by the export, so the exported suite would seed a legacy .env with the NEW spellings
// and never exercise the rename. The token the switch
// carries over is expected in the CURRENT spelling: identity here, the renamed key in the export.
const LEGACY_TOKEN = `${LEGACY.spellings[6]}_API_TOKEN`;
const LEGACY_BRAIN_PIN = LEGACY.brainDataDirEnv;
const CARRIED_TOKEN = renameSpelling(LEGACY_TOKEN, LEGACY.spellings, CURRENT.spellings);
const serviceUnit = require('../lib/service-unit');
const SW = require('../lib/cutover/switch');
const CH = require('../lib/cutover/checkout-helpers');
const { MANUAL_REASONS } = require('../lib/cutover/aux-units');
const { currentMigrator, writeReceiptFile } = require('../lib/migrate/receipt');
// The checkout layout in THIS tree, never spelled: `packages/ctm/` + `bin/` in tools,
// `packages/ctm/` + `tools/` in the OSS export (layout-literal-lint; tools/lib-repo-layout.js and
// packages/shared/repo-root.js are the layout tables, and the export rewrites these module specifiers).
const { projectDirs } = require('../../../tools/lib-repo-layout.js');
const { binDirName } = require('@memda/shared/repo-root.js');
const CTM_DIR = projectDirs().ctm;
const BIN_DIR = binDirName(__dirname);

function tmpHome(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-switch-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function world(t) {
  const home = tmpHome(t);
  const checkout = path.join(home, 'new-co');
  fs.mkdirSync(path.join(checkout, CTM_DIR), { recursive: true });
  fs.writeFileSync(path.join(checkout, CTM_DIR, 'server.js'), '// server\n');
  fs.mkdirSync(path.join(checkout, BIN_DIR), { recursive: true });
  fs.writeFileSync(path.join(checkout, BIN_DIR, 'node-bin.sh'), '#!/bin/sh\necho /opt/node/bin/node\n');
  const legacySource = path.join(home, 'legacy-co');
  fs.mkdirSync(legacySource, { recursive: true });
  return { home, checkout, legacySource };
}

// A tiny, non-empty SQLite "brain", so a fixture legacy home really carries two brain candidates (the
// migrator's own resolution refuses two non-empty ones; this is the shape it refuses on).
function writeBrain(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE brain_local_seq (id TEXT, next_seq INTEGER)');
  db.prepare('INSERT INTO brain_local_seq (id, next_seq) VALUES (?, ?)').run('brain', 7);
  db.close();
  return fs.statSync(file).size;
}

// A world whose legacy source home (`--from`) carries TWO non-empty brains: `<from>/data/<brain>` and
// `<from>/live-data/<brain>`. The source home sits under its own `legacy/` dir, never the target root.
function twoBrainsLegacyHome(t) {
  const w = world(t);
  const from = path.join(w.home, 'legacy', LEGACY.homeDirName);
  const dataBrain = path.join(from, 'data', LEGACY.brainDbFile);
  const liveBrain = path.join(from, 'live-data', LEGACY.brainDbFile);
  writeBrain(dataBrain);
  writeBrain(liveBrain);
  return { tree: { ...w, from }, dataBrain, liveBrain };
}

// Files under dir, excluding everything under the driver's own state dir (the journal, the
// service manifest and the backups, `<home>/<current home dir>-cutover`, which a run may leave behind).
function snapshotFiles(dir, home) {
  const cutover = SW.cutoverDir(home);
  const out = new Map();
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (!full.startsWith(cutover)) out.set(path.relative(dir, full), crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'));
    }
  };
  walk(dir);
  return out;
}

// A REAL receipt, written the way `migrate --rehearse` writes it (the production writer, schema 1,
// THIS code's own migrator sha256). The switch's gate reads it through the production `checkReceipt`, so
// a fixture has to satisfy the production rule rather than a stub -- `go:false`/a stale hash/a different
// sha are produced by overriding the fields here.
let GREEN_MIGRATOR = null;
const greenMigrator = () => (GREEN_MIGRATOR = GREEN_MIGRATOR || currentMigrator());

function writeReceipt(t, { scratch = null, migrator = greenMigrator(), go = true, sourceChanged = [], sourceChangedTotal = sourceChanged.length, extra = {} } = {}) {
  const dir = scratch || tmpHome(t);
  fs.mkdirSync(dir, { recursive: true });
  const receipt = {
    schema: 1,
    at: '2026-11-21T00:00:00.000Z',
    migrator,
    source: { root: '.', brain: { path: null, resolvedFrom: null, carried: [] } },
    counts: {},
    go,
    failed: go ? [] : ['sourceUnchanged'],
    sourceChanged: [...sourceChanged],
    sourceChangedTotal,
    ...extra,
  };
  return writeReceiptFile({ scratchDir: dir, receipt }).file;
}

function fakes(t, overrides = {}) {
  const execCalls = [];
  const runCalls = [];
  const migrateCalls = [];
  const deps = {
    fs,
    platform: 'linux',
    env: {},
    run: (cmd, args) => { runCalls.push([cmd, ...args]); return { status: 0, stdout: '' }; }, // git status --porcelain: clean
    exec: (file, args = []) => { execCalls.push([file, ...args]); return { status: 0, stdout: '', stderr: '' }; },
    httpGet: async () => 200,
    isPortFree: async () => true,
    // The fake machine runs no processes. Without this seam the checkout stop reads the HOST's own
    // process table (/proc on linux, the faked `run` for ps/lsof elsewhere), so the result depended on
    // the host: on macOS the fake's empty lsof answer threw "lsof listed no working directories".
    listProcesses: () => [],
    sleep: async () => {},
    now: () => 'T0',
    log: () => {},
    nodeBin: '/opt/node/bin/node',
    migrate: async (options) => { migrateCalls.push(options); return { ok: true, exitCode: 0, refusals: [] }; },
    realHome: true,
    // Every apply in this file is backed by a fresh green receipt (the fixture above), exactly as
    // the CLI requires. Tests for the gate itself pass their own `receipt`/`receiptCheck` in overrides.
    receipt: writeReceipt(t),
    ...overrides,
  };
  return { deps, execCalls, runCalls, migrateCalls };
}

function seedLegacyEnv(w, body) {
  fs.writeFileSync(path.join(w.legacySource, '.env'), body);
}

// A brand pair whose two service labels are DISTINCT files: that is what the exported product has
// (LEGACY keeps its own label, CURRENT is renamed). Inside this tools tree the two spellings are equal
// (brand.js), so the distinct-file case has to be injected to exercise the legacy-plist move at
// all (runSwitch's own `brand` option; the migrator tests use the same idiom).
const DISTINCT_BRAND = Object.freeze({
  legacy: Object.freeze({ ...LEGACY, serviceLabel: `${LEGACY.serviceLabel}.legacy` }),
  current: Object.freeze({ ...CURRENT, serviceLabel: `${CURRENT.serviceLabel}.current` }),
});

// The other shape: ONE label for both brands, i.e. the legacy plist IS the path the new install
// writes. That identity is what this tools tree has by construction (brand.js); it is injected
// here so the guard is exercised in both trees, the export included.
const SAME_LABEL_BRAND = Object.freeze({
  legacy: Object.freeze({ ...LEGACY, serviceLabel: `${LEGACY.serviceLabel}.same` }),
  current: Object.freeze({ ...CURRENT, serviceLabel: `${LEGACY.serviceLabel}.same` }),
});

// A darwin world: the same checkout/legacy pair, plus the LEGACY launch agent's plist in the home
// LaunchAgents dir -- the file the migrator boots out and its rollback re-bootstraps.
function darwinWorld(t, brand = { legacy: LEGACY, current: CURRENT }) {
  const w = world(t);
  const label = brand.legacy.serviceLabel;
  const plist = path.join(w.home, 'Library', 'LaunchAgents', `${label}.plist`);
  const bytes = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    `<key>Label</key><string>${label}</string>`,
    '<key>ProgramArguments</key><array><string>/legacy/node</string></array>',
    '</dict></plist>',
    '',
  ].join('\n');
  fs.mkdirSync(path.dirname(plist), { recursive: true });
  fs.writeFileSync(plist, bytes, { mode: 0o644 });
  return {
    ...w,
    brand,
    label,
    plist,
    bytes,
    backup: path.join(serviceUnit.backupDir(w.home, CURRENT), `legacy-${label}.plist`),
    installed: path.join(w.home, 'Library', 'LaunchAgents', `${brand.current.serviceLabel}.plist`),
  };
}

// The recorded service step of the switch journal at `home`.
function serviceRecord(home) {
  const journal = JSON.parse(fs.readFileSync(SW.journalFile(home), 'utf8'));
  return journal.steps.find((step) => step.name === 'service');
}

// The aux step's journal record at `home` (lib/cutover/aux-units.js is what it drives).
function auxRecord(home) {
  const journal = JSON.parse(fs.readFileSync(SW.journalFile(home), 'utf8'));
  return journal.steps.find((step) => step.name === 'aux');
}

// The two synthetic user jobs the aux step finds, with neutral names: one runs a script that exists in
// BOTH the legacy checkout and the new one (a pure prefix swap, so it is rewritten in place), one runs
// a script under the legacy DATA home (manual: stopped and listed for the owner checklist, never
// rewritten). The names are fixtures -- no owner job, hostname or machine nickname appears here.
const AUX_REWRITE = 'sandbox-aux-check.service';
const AUX_MANUAL = 'sandbox-aux-report.service';
const AUX_SCRIPT = 'aux-scripts/check.js';

function auxUnit(execStart) {
  return ['[Service]', 'Type=oneshot', `ExecStart=${execStart}`, ''].join('\n');
}

function seedAuxJobs(w) {
  const unitDir = path.join(w.home, '.config', 'systemd', 'user');
  fs.mkdirSync(unitDir, { recursive: true });
  const scripts = {
    legacy: path.join(w.legacySource, AUX_SCRIPT),
    next: path.join(w.checkout, AUX_SCRIPT),
    home: path.join(w.home, LEGACY.homeDirName, AUX_SCRIPT),
  };
  for (const file of Object.values(scripts)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '// synthetic aux job\n');
  }
  const files = { rewrite: path.join(unitDir, AUX_REWRITE), manual: path.join(unitDir, AUX_MANUAL) };
  fs.writeFileSync(files.rewrite, auxUnit(`/opt/node/bin/node ${scripts.legacy}`));
  fs.writeFileSync(files.manual, auxUnit(`/bin/sh ${scripts.home}`));
  return { unitDir, files, scripts };
}

// The migrator's journal path, seeded so the rollback's migrator step has something to undo.
function seedMigrateJournal(home) {
  const file = SW.migrateJournalPath(home, { current: CURRENT });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"schema":1,"steps":[]}\n');
  return file;
}

test('the happy path runs the steps in order and journals them', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=synthetic-secret\nCTM_DATA_DIR=${path.join(w.home, LEGACY.homeDirName, 'data')}\n`);
  const { deps, execCalls, migrateCalls } = fakes(t);
  const result = await SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, port: 3456 });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.steps.map((step) => step.name), [...SW.STEPS]);
  // The fixture's receipt is a fresh green go (backing 'quiesced-go'), so the in-window rehearsal
  // (STEPS[2]) is the one step recorded as skipped; every other step ran to done.
  assert.deepEqual(result.steps.filter((step) => step.skipped).map((step) => step.name), ['rehearse']);
  assert.equal(result.steps.every((step) => step.skipped || step.state === 'done'), true);
  assert.deepEqual(migrateCalls.map((call) => call.verb), ['apply']);
  assert.equal(migrateCalls[0].sandbox, false, 'a real run is not the migrator sandbox');
  assert.equal(typeof migrateCalls[0].exec, 'function', 'the guarded exec is passed to the migrator');
  assert.deepEqual(result.env.keys, [CARRIED_TOKEN], 'the data-dir pin is dropped, the token kept');
  assert.deepEqual(result.env.dropped, ['CTM_DATA_DIR']);
  // The switch OWNS the stop now: quiesce stops the legacy unit FIRST, then the service install and the
  // enable (the legacy unit stop precedes daemon-reload because quiesce runs before the service step).
  assert.deepEqual(execCalls, [
    ['systemctl', '--user', 'stop', LEGACY.serviceUnit],
    ['systemctl', '--user', 'daemon-reload'],
    ['systemctl', '--user', 'disable', LEGACY.serviceUnit],
    ['systemctl', '--user', 'enable', '--now', CURRENT.checkoutServiceUnit],
  ]);
  assert.ok(fs.existsSync(SW.journalFile(w.home)), 'the journal is on disk');
  const journal = JSON.parse(fs.readFileSync(SW.journalFile(w.home), 'utf8'));
  assert.deepEqual(journal.steps.map((step) => step.name), [...SW.STEPS]);
});

// The switch OWNS the stop. On a quiesced-go switch (no window step) the quiesce step stops the
// legacy unit and then the whole legacy tree BEFORE the first migrator call, all through the seams.
test('quiesce stops the legacy unit, then the legacy tree, before the first migrator call', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  const order = [];
  const dead = new Set();
  const signal = (pid, sig) => {
    if (sig === 0) {
      if (dead.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      return;
    }
    order.push(`signal ${pid} ${sig}`);
    if (sig === 'SIGTERM') dead.add(pid);
  };
  const treeProc = { pid: 515151, argv: ['node', path.join(w.legacySource, 'scripts', 'writer.js')], cgroup: null };
  const listProcesses = () => [treeProc];
  const exec = (file, args = []) => { order.push(`exec ${file} ${args.join(' ')}`); return { status: 0, stdout: '', stderr: '' }; };
  const migrate = async () => { order.push('migrate'); return { ok: true, exitCode: 0, refusals: [] }; };
  const { deps } = fakes(t, { exec, listProcesses, signal, helperStopMs: 0, migrate });
  const result = await SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(order[0], `exec systemctl --user stop ${LEGACY.serviceUnit}`, `the legacy unit stop is the first effect: ${order.join(' | ')}`);
  assert.equal(order[1], 'signal 515151 SIGTERM', `the tree stop follows it: ${order.join(' | ')}`);
  assert.ok(order.indexOf('migrate') > 1, `the stop precedes the first migrator call: ${order.join(' | ')}`);
});

// A dry run lists what it would stop and signals nothing (the same stop, minus the effect).
test('a dry run lists the legacy tree it would stop and signals nothing', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  const sent = [];
  const treeProc = { pid: 616161, argv: ['node', path.join(w.legacySource, 'scripts', 'writer.js')], cgroup: null };
  const { deps, execCalls } = fakes(t, { listProcesses: () => [treeProc], signal: (pid, sig) => sent.push(`${pid} ${sig}`), helperStopMs: 0, realHome: false });
  const result = await SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, dryRun: true });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.deepEqual(sent, [], 'a dry run signals nothing');
  assert.deepEqual(execCalls, [], 'a dry run runs no service command');
  assert.ok(result.notes.some((line) => line.includes('would stop') && line.includes('616161')), `the dry run lists the target: ${result.notes.join(' | ')}`);
});

test('a second run skips every already-done step (idempotent re-run)', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  const first = fakes(t);
  const r1 = await SW.runSwitch({ ...first.deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(r1.exitCode, 0);
  const second = fakes(t);
  const r2 = await SW.runSwitch({ ...second.deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(r2.exitCode, 0);
  assert.equal(r2.steps.every((step) => step.skipped === true), true, 'every step reports skipped');
  assert.deepEqual(second.migrateCalls, [], 'the migrator is not called again');
  assert.deepEqual(second.execCalls, [], 'no service command runs again');
});

test('an apply after a rollback starts from preflight and archives the rolled-back journal', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  const first = fakes(t);
  assert.equal((await SW.runSwitch({ ...first.deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource })).exitCode, 0);
  const back = fakes(t);
  assert.equal((await SW.runSwitch({ ...back.deps, verb: 'rollback', home: w.home, checkout: w.checkout, legacySource: w.legacySource })).exitCode, 0);
  const again = fakes(t, { now: () => 'T1' });
  const r3 = await SW.runSwitch({ ...again.deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(r3.exitCode, 0);
  assert.deepEqual(r3.steps.filter((step) => step.skipped).map((step) => step.name), ['rehearse'],
    'every effect step re-runs after a rollback; only the quiesced-go in-window rehearsal is skipped');
  assert.deepEqual(again.migrateCalls.map((call) => call.verb), ['apply'], 'the migrator runs again');
  const archived = fs.readdirSync(path.dirname(SW.journalFile(w.home))).filter((name) => name.endsWith('.rolled-back'));
  assert.equal(archived.length, 1, 'the rolled-back journal is kept as history');
});

test('the env step ALWAYS drops a non-default data-dir pin (never refuses) and prints no value', async (t) => {
  const w = world(t);
  const secret = 'synthetic-secret-value-xyz';
  // A real machine's legacy .env: the brain lives at <home>/.memda/live-data. This must migrate.
  seedLegacyEnv(w, `${LEGACY_TOKEN}=${secret}\n${LEGACY_BRAIN_PIN}=${path.join(w.home, LEGACY.homeDirName, 'live-data')}\nCTM_DATA_DIR=/somewhere/else/data\n`);
  const logs = [];
  const { deps, migrateCalls } = fakes(t, { log: (line) => logs.push(line) });
  const result = await SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.deepEqual(result.env.dropped, [LEGACY_BRAIN_PIN, 'CTM_DATA_DIR'], 'both spellings dropped, whatever they named');
  assert.deepEqual(result.env.keys, [CARRIED_TOKEN], 'the pin is not carried into the new .env');
  const written = fs.readFileSync(path.join(w.checkout, '.env'), 'utf8');
  assert.equal(written.includes(LEGACY_BRAIN_PIN), false, 'the pin is not written');
  assert.equal(written.includes('CTM_DATA_DIR'), false);
  assert.equal(logs.some((line) => line.includes(secret)), false, 'no .env value is ever printed');
  assert.deepEqual(migrateCalls.map((call) => call.verb), ['apply']);
});

// A fresh install's first-.env writer marks a never-booted home (repo trust's first-run seed); the
// switch adopts an existing home, so the new checkout .env must never carry the marker.
const FRESH_MARKER = SW.FRESH_INSTALL_ONLY_KEYS[0];

test('the env step drops a fresh-install marker carried in the legacy .env', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n${FRESH_MARKER}=1\n`);
  const { deps } = fakes(t);
  const result = await SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.deepEqual(result.env.dropped, [FRESH_MARKER]);
  assert.deepEqual(result.env.keys, [CARRIED_TOKEN]);
  assert.equal(fs.readFileSync(path.join(w.checkout, '.env'), 'utf8').includes(FRESH_MARKER), false);
});

test('with no legacy .env, the kept checkout .env loses only the fresh-install marker; rollback restores it', async (t) => {
  const w = world(t);
  const target = path.join(w.checkout, '.env');
  const fresh = `# generated\nCTM_PORT=3456\n${FRESH_MARKER}=1\nexport OTHER_KEY="kept"\n`;
  fs.writeFileSync(target, fresh);
  const dry = await SW.runSwitch({ ...fakes(t).deps, dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(dry.exitCode, 0, JSON.stringify(dry.refusals));
  assert.equal(fs.readFileSync(target, 'utf8'), fresh, 'a dry run writes nothing');
  const result = await SW.runSwitch({ ...fakes(t).deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.deepEqual(result.env.dropped, [FRESH_MARKER]);
  assert.deepEqual(result.env.keys, ['CTM_PORT', 'OTHER_KEY']);
  assert.equal(fs.readFileSync(target, 'utf8'), '# generated\nCTM_PORT=3456\nexport OTHER_KEY="kept"\n', 'every other line is kept byte for byte');
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  const back = await SW.runSwitch({ ...fakes(t).deps, verb: 'rollback', home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(back.exitCode, 0, JSON.stringify(back.refusals));
  assert.equal(fs.readFileSync(target, 'utf8'), fresh, 'the rollback restores the original .env');
});

test('with no legacy .env and no marker, the kept checkout .env is untouched', async (t) => {
  const w = world(t);
  const target = path.join(w.checkout, '.env');
  fs.writeFileSync(target, 'CTM_PORT=3456\n');
  const result = await SW.runSwitch({ ...fakes(t).deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.deepEqual(result.env.dropped, []);
  assert.equal(fs.existsSync(`${target}.cutover-backup`), false, 'nothing to back up');
  assert.equal(fs.readFileSync(target, 'utf8'), 'CTM_PORT=3456\n');
});

// ---- The .env backup is 0600 ------
//
// The cut-over backs up an existing .env before replacing it (envStep's transform branch, and
// keepCheckoutEnvStep's fresh-install-marker drop). It used copyFileSync, which keeps the SOURCE
// file's mode, so a world-readable 0644 .env produced a 0644 backup holding the same secrets. Both
// sites now go through writeDurable at 0600; the backup must still be the original BYTES, so the
// rollback restores it exactly. Mode bits are not POSIX on win32, so these skip there.
const ENV_BACKUP_MODE_SKIP = process.platform === 'win32' ? 'POSIX mode bits only' : false;

test('env transform: a 0644 target .env is backed up 0600 byte-identical, and the rollback restores it', { skip: ENV_BACKUP_MODE_SKIP }, async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=synthetic-legacy-secret\n`);
  const target = path.join(w.checkout, '.env');
  const original = '# an existing, differing .env\nMEMDA_API_TOKEN=other\n';
  fs.writeFileSync(target, original);
  fs.chmodSync(target, 0o644); // the source mode the old copyFileSync carried onto the backup
  // A stale backup from a previous run, left world-readable: writeDurable must REPLACE its inode 0600.
  const backup = `${target}.cutover-backup`;
  fs.writeFileSync(backup, 'stale\n');
  fs.chmodSync(backup, 0o644);
  const result = await SW.runSwitch({ ...fakes(t).deps, backupEnv: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(fs.readFileSync(backup, 'utf8'), original, 'the backup is the original .env, byte for byte');
  assert.equal(fs.statSync(backup).mode & 0o777, 0o600, 'the backup is 0600, not the source 0644 (nor the stale 0644)');
  const back = await SW.runSwitch({ ...fakes(t).deps, verb: 'rollback', home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(back.exitCode, 0, JSON.stringify(back.refusals));
  assert.equal(fs.readFileSync(target, 'utf8'), original, 'the rollback restores the original .env byte for byte');
});

test('env keep-checkout: a 0644 kept .env is backed up 0600 byte-identical, and the rollback restores it', { skip: ENV_BACKUP_MODE_SKIP }, async (t) => {
  const w = world(t); // no legacy .env -> keepCheckoutEnvStep drops the fresh-install marker
  const target = path.join(w.checkout, '.env');
  const original = `# generated\nCTM_PORT=3456\n${FRESH_MARKER}=1\nexport OTHER_KEY="kept"\n`;
  fs.writeFileSync(target, original);
  fs.chmodSync(target, 0o644);
  const backup = `${target}.cutover-backup`;
  const result = await SW.runSwitch({ ...fakes(t).deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(fs.readFileSync(backup, 'utf8'), original, 'the backup is the original kept .env, byte for byte');
  assert.equal(fs.statSync(backup).mode & 0o777, 0o600, 'the backup is 0600, not the source 0644');
  const back = await SW.runSwitch({ ...fakes(t).deps, verb: 'rollback', home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(back.exitCode, 0, JSON.stringify(back.refusals));
  assert.equal(fs.readFileSync(target, 'utf8'), original, 'the rollback restores the original .env byte for byte');
});

// ---- rollback outcome checks --------------------------------------------------------------------
// A stop command can exit 0 and leave the new service running; the rollback must check the port came
// free before it undoes anything under that service, and must see the legacy CTM answer at the end.

test('rollback refuses before the migrator rollback while the new service still holds the port', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  assert.equal((await SW.runSwitch({ ...fakes(t).deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, port: 4321 })).exitCode, 0);
  seedMigrateJournal(w.home);
  const held = fakes(t, { isPortFree: async () => false, stopTimeoutMs: 0 });
  const back = await SW.runSwitch({ ...held.deps, verb: 'rollback', home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(back.exitCode, 1);
  assert.ok(back.refusals.some((line) => line.includes('port 4321 is still in use')), JSON.stringify(back.refusals));
  assert.deepEqual(held.migrateCalls, [], 'the migrator rollback never runs under a live new service');
  assert.ok(fs.existsSync(path.join(w.checkout, '.env')), 'the env undo did not run either');
});

test('rollback exits 1 when the legacy CTM does not answer again', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  assert.equal((await SW.runSwitch({ ...fakes(t).deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, port: 4321 })).exitCode, 0);
  const probes = [];
  const down = fakes(t, { httpGet: async (url) => { probes.push(url); return 503; }, verifyTimeoutMs: 0 });
  const back = await SW.runSwitch({ ...down.deps, verb: 'rollback', home: w.home, checkout: w.checkout, legacySource: w.legacySource, port: 9999 });
  assert.equal(back.exitCode, 1);
  assert.deepEqual(probes, ['http://127.0.0.1:4321/livez'], 'the port the run started on, not the rollback flag');
  assert.deepEqual(back.legacyVerify, { port: 4321, ctm: 503 });
  assert.ok(back.refusals.some((line) => line.includes('legacy CTM did not stay up on port 4321')), JSON.stringify(back.refusals));
});

test('rollback restores the agent config the new service first boot rewrote', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  const settings = path.join(w.home, '.claude', 'settings.json');
  const codex = path.join(w.home, '.codex', 'config.toml');
  const marketplaces = path.join(w.home, '.claude', 'plugins', 'known_marketplaces.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, '{"hooks":"legacy"}\n', { mode: 0o640 });
  fs.mkdirSync(path.dirname(codex), { recursive: true });
  fs.writeFileSync(codex, 'model = "legacy"\n');
  // The new service's first boot, simulated at its `enable --now`: rewrites two files, creates one.
  const boot = (file, args = []) => {
    if (args.includes('--now') && args.includes('enable')) {
      fs.writeFileSync(settings, '{"hooks":"new"}\n');
      fs.writeFileSync(codex, 'model = "new"\n');
      fs.mkdirSync(path.dirname(marketplaces), { recursive: true });
      fs.writeFileSync(marketplaces, '{"local":"new"}\n');
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  const applied = await SW.runSwitch({ ...fakes(t, { exec: boot }).deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(applied.exitCode, 0, JSON.stringify(applied.refusals));
  assert.equal(fs.readFileSync(settings, 'utf8'), '{"hooks":"new"}\n', 'the boot rewrote it');
  const back = await SW.runSwitch({ ...fakes(t, { now: () => 'T0' }).deps, verb: 'rollback', home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(back.exitCode, 0, JSON.stringify(back.refusals));
  assert.equal(fs.readFileSync(settings, 'utf8'), '{"hooks":"legacy"}\n');
  assert.equal(fs.statSync(settings).mode & 0o777, 0o640, 'and its mode');
  assert.equal(fs.readFileSync(codex, 'utf8'), 'model = "legacy"\n');
  assert.equal(fs.existsSync(marketplaces), false, 'a file the boot created is moved beside, never left at its own path');
  assert.deepEqual(back.agentConfigRestored.sort(), [path.join('.claude', 'plugins', 'known_marketplaces.json'), path.join('.claude', 'settings.json'), path.join('.codex', 'config.toml')].sort());
  // EVERY file the boot touched differs from the pre-switch snapshot, so each is kept beside first
  // (the snapshot is the only reference the switch has -- it cannot hash the boot's own write).
  assert.deepEqual(back.agentConfigKept.sort(), [
    `${settings}.rolled-back-T0`,
    `${codex}.rolled-back-T0`,
    `${marketplaces}.rolled-back-T0`,
  ].sort(), 'nothing the new service wrote is overwritten without keeping it');
  assert.equal(fs.readFileSync(`${settings}.rolled-back-T0`, 'utf8'), '{"hooks":"new"}\n', 'the kept file holds what the boot wrote');
  assert.equal(fs.readFileSync(`${marketplaces}.rolled-back-T0`, 'utf8'), '{"local":"new"}\n', 'the file the boot created is kept too');
});

// ---- the detached checkout workers the switch stops at a hand-over (lib/cutover/checkout-helpers.js,
// measured in the sandbox rehearsal: the session-host pools and the MCP gateway outlive a service stop)

test('the start step stops the legacy checkout\'s workers before the new service starts', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  const order = [];
  const dead = new Set();
  // Only the real signals are recorded (sig 0 is the liveness probe) so the array is the ORDER the
  // stop and the service exec happened in.
  const signal = (pid, sig) => {
    if (sig === 0) {
      if (dead.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      return;
    }
    order.push(`signal ${pid} ${sig}`);
    if (sig === 'SIGTERM') dead.add(pid);
  };
  const worker = { pid: 424242, argv: ['node', path.join(w.legacySource, CTM_DIR, 'workers', 'session-host-pool-process.js')] };
  const service = { pid: 424243, argv: ['node', path.join(w.legacySource, CTM_DIR, 'server.js')] };
  const listProcesses = () => [worker, service];
  const exec = (file, args = []) => { order.push(`exec ${file} ${args.join(' ')}`); return { status: 0, stdout: '', stderr: '' }; };
  const { deps } = fakes(t, { exec, listProcesses, signal, helperStopMs: 0 });
  const result = await SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  // The widened identity makes the legacy server a tree process too, so the start step's own listing
  // finds BOTH (the quiesce step already stopped them; this is the same set re-proven before enable).
  assert.deepEqual(result.legacyHelpers.found.map((entry) => entry.pid), [424242, 424243], 'the worker and the legacy server are both matched by identity');
  const signals = order.filter((line) => line.startsWith('signal'));
  assert.ok(signals.includes('signal 424242 SIGTERM') && signals.includes('signal 424243 SIGTERM'), `both are signalled: ${signals.join(' | ')}`);
  const enableAt = order.indexOf(`exec systemctl --user enable --now ${CURRENT.checkoutServiceUnit}`);
  assert.ok(enableAt >= 0, `the new unit is enabled: ${order.join(' | ')}`);
  assert.ok(order.indexOf('signal 424242 SIGTERM') < enableAt, `the legacy workers are stopped before the new service is enabled: ${order.join(' | ')}`);
  assert.ok(order.indexOf('signal 424243 SIGTERM') < enableAt, `the legacy server is stopped before the new service is enabled: ${order.join(' | ')}`);
});

test('rollback stops the new checkout\'s workers before the migrator rollback, and refuses if one survives', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  assert.equal((await SW.runSwitch({ ...fakes(t).deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource })).exitCode, 0);
  seedMigrateJournal(w.home);
  const listProcesses = () => [{ pid: 434343, argv: ['node', path.join(w.checkout, 'packages', 'ctm', 'workers', 'x.js')] }];
  // A worker that ignores both signals: the stop reports it, and the rollback must refuse BEFORE the
  // migrator rollback (which would rename a data home a live worker is still writing to).
  const stuck = fakes(t, { listProcesses, signal: () => {}, helperStopMs: 0 });
  const refused = await SW.runSwitch({ ...stuck.deps, verb: 'rollback', home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(refused.exitCode, 1);
  assert.ok(refused.refusals.some((line) => line.includes('new checkout worker(s) still running')), JSON.stringify(refused.refusals));
  assert.deepEqual(stuck.migrateCalls, [], 'the migrator rollback never runs under a live new checkout worker');

  // The same rollback with a signal that kills on SIGTERM: the stop succeeds and the rollback completes.
  const dead = new Set();
  const signal = (pid, sig) => {
    if (sig === 0) {
      if (dead.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      return;
    }
    if (sig === 'SIGTERM') dead.add(pid);
  };
  const killing = fakes(t, { listProcesses, signal, helperStopMs: 0 });
  const rolled = await SW.runSwitch({ ...killing.deps, verb: 'rollback', home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(rolled.exitCode, 0, JSON.stringify(rolled.refusals));
  assert.deepEqual(rolled.newHelpers.found.map((entry) => entry.pid), [434343]);
  assert.deepEqual(rolled.newHelpers.survivors, []);
});

// A checkout that already has a DIFFERING .env is refused at PREFLIGHT, before quiesce
// stops anything. The old refusal fired at the env step (step 5, after the stop), so a real machine was
// stopped and left down over a flag only discoverable from the refusal.
test('a differing target .env refuses at preflight, before any stop or unit command', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  const target = path.join(w.checkout, '.env');
  fs.writeFileSync(target, 'MEMDA_API_TOKEN=other\n');
  const { deps, execCalls, runCalls, migrateCalls } = fakes(t);
  const result = await SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(result.exitCode, 1);
  // The message names the file and the flag.
  assert.ok(result.refusals.some((line) => line.includes(target) && line.includes('--backup-env')), result.refusals.join(' | '));
  // Nothing was stopped, started or migrated: preflight ran, no later step did.
  assert.deepEqual(execCalls, [], 'no service-manager (stop/daemon-reload/disable/enable) command ran');
  assert.equal(runCalls.every(([cmd]) => cmd === 'git'), true, `only the read-only checkout probe (git status) ran: ${JSON.stringify(runCalls)}`);
  assert.deepEqual(migrateCalls, [], 'the migrator never ran');
  assert.equal(result.steps.some((step) => step.state === 'done'), false, 'no step completed');
  assert.equal(fs.readFileSync(target, 'utf8'), 'MEMDA_API_TOKEN=other\n', 'the target .env is untouched');

  // --backup-env passes preflight and the run completes.
  const ok = await SW.runSwitch({ ...fakes(t).deps, backupEnv: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(ok.exitCode, 0, JSON.stringify(ok.refusals));
});

test('a dry run reports the differing .env as a refusal too', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  const target = path.join(w.checkout, '.env');
  fs.writeFileSync(target, 'MEMDA_API_TOKEN=other\n');
  const dry = await SW.runSwitch({ ...fakes(t).deps, dryRun: true, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(dry.exitCode, 1);
  assert.ok(dry.refusals.some((line) => line.includes(target) && line.includes('--backup-env')), dry.refusals.join(' | '));
  assert.equal(fs.readFileSync(target, 'utf8'), 'MEMDA_API_TOKEN=other\n', 'a dry run writes nothing');
});

// The keep-checkout path (no legacy .env) never refuses on --backup-env: preflight must not either, or
// it would refuse a checkout whose own .env the switch simply keeps.
test('with no legacy .env a pre-existing checkout .env does not refuse at preflight', async (t) => {
  const w = world(t);
  fs.writeFileSync(path.join(w.checkout, '.env'), 'CTM_PORT=3456\n');
  const result = await SW.runSwitch({ ...fakes(t).deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
});

test('rollback returns the HOME to its pre-state from every step boundary', async (t) => {
  const EFFECTS = ['migrate', 'env', 'service', 'start'];
  // The fixture's receipt is a quiesced go, so the in-window rehearsal (STEPS[2]) is skipped and has
  // no crash boundary here; its own crash/rollback path is exercised by cutover-switch-window.test.js.
  for (const boundary of SW.STEPS.filter((name) => name !== 'rehearse')) {
    const w = world(t);
    seedLegacyEnv(w, `${LEGACY_TOKEN}=synthetic\nCTM_DATA_DIR=${path.join(w.home, LEGACY.homeDirName, 'data')}\n`);
    const before = snapshotFiles(w.home, w.home);
    const stop = new Error(`stop-after:${boundary}`);
    const { deps } = fakes(t, { crash: (name) => { if (name === boundary) throw stop; } });
    await assert.rejects(
      SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource }),
      (error) => error === stop,
    );
    // The crash fired AFTER the effect but BEFORE 'done': the journal must show that step started with
    // its undo already recorded.
    const journal = JSON.parse(fs.readFileSync(SW.journalFile(w.home), 'utf8'));
    const record = journal.steps.find((step) => step.name === boundary);
    assert.equal(record.state, 'started', `${boundary} is left started`);
    if (EFFECTS.includes(boundary)) assert.ok(record.undo, `${boundary} recorded its undo before the effect`);
    const rb = fakes(t, { verb: 'rollback' });
    const result = await SW.runSwitch({ ...rb.deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, verb: 'rollback' });
    assert.equal(result.exitCode, 0, `rollback from ${boundary} exits 0: ${JSON.stringify(result.refusals)}`);
    assert.deepEqual(snapshotFiles(w.home, w.home), before, `rollback from ${boundary} restores the pre-state`);
  }
});

test('rollback acts on a started-with-undo step even when the migrator wrote no journal', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  const stop = new Error('stop-after:migrate');
  const { deps } = fakes(t, { crash: (name) => { if (name === 'migrate') throw stop; } });
  await assert.rejects(SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource }), (e) => e === stop);
  const { deps: rbDeps, migrateCalls } = fakes(t);
  const result = await SW.runSwitch({ ...rbDeps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, verb: 'rollback' });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.deepEqual(migrateCalls, [], 'no migrator journal exists, so its rollback is not called (tolerated)');
});

// ---- The set-aside of a non-empty target home ---------------------------------
//
// Every owner machine's `<home>/<current home dir>` is non-empty, and the migrator refuses one by
// default. The driver passes the module option the CLI maps `--set-aside-existing-target` to, so the
// migrator renames the pre-existing tree aside (`<target>.pre-migrate-<UTC stamp>`, never a delete)
// and its own `--rollback` renames it back. The tests below drive that with the INJECTED migrator;
// the real one is exercised end to end by cutover-rehearsal.test.js scenario E.

// A target home with one file in it, and the source home kept somewhere else: in THIS tree the two
// brand spellings are equal (`~/.memda`), so `--from` would otherwise BE the target root.
function targetWorld(t) {
  const w = world(t);
  const targetRoot = path.join(w.home, CURRENT.homeDirName);
  fs.mkdirSync(targetRoot, { recursive: true });
  fs.writeFileSync(path.join(targetRoot, 'sentinel.txt'), 'a non-empty pre-existing target home\n');
  const from = path.join(w.home, 'legacy', LEGACY.homeDirName);
  fs.mkdirSync(path.join(from, 'data'), { recursive: true });
  return { ...w, targetRoot, from, setAsideTo: `${targetRoot}.pre-migrate-2026-01-01T00-00-00-000Z` };
}

test('apply asks the migrator to set a non-empty target aside and records the path it moved', async (t) => {
  const w = targetWorld(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  const calls = [];
  const logs = [];
  const { deps } = fakes(t, {
    log: (line) => logs.push(line),
    migrate: async (options) => {
      calls.push(options);
      return { ok: true, exitCode: 0, refusals: [], setAside: { action: 'set-aside', from: w.targetRoot, to: w.setAsideTo, at: 'T0', files: 1 } };
    },
  });
  const result = await SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, from: w.from });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(calls[0].setAsideExistingTarget, true, 'the driver asks the migrator for the set-aside (the CLI flag\'s own option)');
  assert.deepEqual(result.setAside, { action: 'set-aside', from: w.targetRoot, to: w.setAsideTo, at: 'T0', files: 1 });
  const record = JSON.parse(fs.readFileSync(SW.journalFile(w.home), 'utf8')).steps.find((step) => step.name === 'migrate');
  assert.equal(String(record.postcondition).includes(w.setAsideTo), true, `the step postcondition names the set-aside: ${record.postcondition}`);

  // preflight: a populated target is reported as "will be renamed aside", never as a dead end, and the
  // driver itself neither renames nor deletes anything (the migrator owns both halves).
  const note = result.notes.find((line) => line.includes(w.targetRoot));
  assert.equal(typeof note, 'string', `preflight reports the populated target: ${JSON.stringify(result.notes)}`);
  assert.equal(note.includes('.pre-migrate-'), true, `and names the set-aside path: ${note}`);
  assert.equal(note.includes('never deleted'), true, `...and that it is not deleted: ${note}`);
  assert.equal(note.includes('refuses a non-empty target'), false, 'the old dead-end wording is gone');
  assert.equal(logs.includes(note), true, 'the note is logged too');
  assert.equal(fs.readFileSync(path.join(w.targetRoot, 'sentinel.txt'), 'utf8'), 'a non-empty pre-existing target home\n', 'nothing under the target home was touched by the driver');
});

test('an EMPTY target records no set-aside, and a dry run reports the one it would perform', async (t) => {
  // An empty (here: absent) target home: the migrator sets nothing aside, so result.setAside is null.
  const clean = world(t);
  seedLegacyEnv(clean, `${LEGACY_TOKEN}=x\n`);
  const cleanFakes = fakes(t);
  const cleanResult = await SW.runSwitch({ ...cleanFakes.deps, home: clean.home, checkout: clean.checkout, legacySource: clean.legacySource });
  assert.equal(cleanResult.exitCode, 0, JSON.stringify(cleanResult.refusals));
  assert.equal(cleanResult.setAside, null, 'nothing was set aside');
  assert.equal(cleanResult.notes.some((line) => line.includes('.pre-migrate-')), false, 'and nothing claims otherwise');
  assert.equal(cleanFakes.migrateCalls[0].setAsideExistingTarget, true, 'the option is passed either way: it is the migrator that decides');

  // A dry run passes it too, so the plan names the path it WOULD move, and nothing is moved.
  const w = targetWorld(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  const calls = [];
  const { deps } = fakes(t, {
    realHome: false,
    migrate: async (options) => {
      calls.push(options);
      return { ok: true, exitCode: 0, refusals: [], setAside: { action: 'would-set-aside', from: w.targetRoot, to: w.setAsideTo, at: 'T0', files: null } };
    },
  });
  const result = await SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, from: w.from, dryRun: true });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(calls[0].dryRun, true);
  assert.equal(calls[0].setAsideExistingTarget, true, 'the dry run asks for the set-aside as well');
  assert.equal(result.setAside.action, 'would-set-aside');
  const record = result.steps.find((step) => step.name === 'migrate');
  assert.equal(String(record.postcondition).includes(w.setAsideTo), true, `the dry-run step says what it would move: ${record.postcondition}`);
  assert.equal(fs.existsSync(path.join(w.targetRoot, 'sentinel.txt')), true, 'the dry run moved nothing');
});

test('rollback calls the migrator\'s own rollback and reports the set-aside it restored', async (t) => {
  const w = targetWorld(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  const first = fakes(t);
  assert.equal((await SW.runSwitch({ ...first.deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, from: w.from })).exitCode, 0);
  // The migrator's journal is what its rollback reads the set-aside record back out of.
  seedMigrateJournal(w.home);
  const verbs = [];
  const keptNew = {
    to: path.join(SW.cutoverDir(w.home), 'rolled-back', '2026-01-01T00-00-00-000Z'),
    files: 4,
    bytes: 128,
    writtenSinceSwitch: { files: 3, tables: { 'data/core.db': { worker_sessions: 2 } }, baseline: 'none' },
  };
  const { deps } = fakes(t, {
    migrate: async (options) => {
      verbs.push(options.verb);
      return { ok: true, exitCode: 0, refusals: [], rollback: { removed: [], setAside: { to: w.setAsideTo, files: 2 }, keptNew } };
    },
  });
  const rolled = await SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, from: w.from, verb: 'rollback' });
  assert.equal(rolled.exitCode, 0, JSON.stringify(rolled.refusals));
  assert.deepEqual(verbs, ['rollback'], 'the migrator\'s OWN rollback is the one called: it is what renames the set-aside back');
  assert.deepEqual(rolled.migrateRollback, { ok: true, exitCode: 0, refusals: [], setAside: { to: w.setAsideTo, files: 2 }, keptNew });
  assert.equal(rolled.migrateRollback.keptNew.to, keptNew.to, 'the new home was set aside, not deleted: the folder reaches the driver report');
  const journal = JSON.parse(fs.readFileSync(SW.journalFile(w.home), 'utf8'));
  assert.deepEqual(journal.rolledBackKept, keptNew, 'and the switch journal records it for --delete-rolled-back');
  assert.equal(rolled.notes.some((line) => line.includes(w.setAsideTo)), true, `the run names the set-aside it restored: ${JSON.stringify(rolled.notes)}`);
  assert.equal(rolled.notes.some((line) => line.includes(keptNew.to) && line.includes('nothing was deleted')), true, `and the folder the new home went to: ${JSON.stringify(rolled.notes)}`);
});

test('the sandbox guard refuses --apply with no marker and no --real-home, before any write', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  const { deps, execCalls } = fakes(t, { realHome: false });
  const result = await SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(result.exitCode, 1);
  assert.ok(result.refusals[0].includes('.cutover-sandbox') || result.refusals[0].includes('--real-home'));
  assert.deepEqual(execCalls, []);
  assert.equal(fs.existsSync(SW.journalFile(w.home)), false, 'no journal was written');
  assert.equal(fs.existsSync(path.join(w.home, '.config')), false, 'nothing was written under HOME');
});

test('in a sandbox the exec refuses systemctl without a fake service manager, and runs the fake when set', async (t) => {
  const w = world(t);
  fs.writeFileSync(path.join(w.home, SW.SANDBOX_MARKER), '');
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  // Marker present, no CUTOVER_FAKE_SERVICE_BIN and no injected exec: the guarded exec is built.
  const noFake = fakes(t);
  const refused = await SW.runSwitch({
    fs, platform: 'linux', env: {}, run: noFake.deps.run, listProcesses: noFake.deps.listProcesses, httpGet: noFake.deps.httpGet, isPortFree: noFake.deps.isPortFree,
    sleep: noFake.deps.sleep, now: noFake.deps.now, log: noFake.deps.log, nodeBin: noFake.deps.nodeBin, migrate: noFake.deps.migrate,
    receipt: noFake.deps.receipt,
    home: w.home, checkout: w.checkout, legacySource: w.legacySource,
  });
  assert.equal(refused.exitCode, 1);
  assert.ok(refused.refusals.some((line) => line.includes('CUTOVER_FAKE_SERVICE_BIN')), 'the refusal names the fake-bin env var');
  assert.equal(noFake.runCalls.some(([cmd]) => cmd === 'systemctl'), false, 'the real systemctl never ran');

  // With a fake service manager the command is the fake, invoked by absolute path.
  const fakeDir = path.join(w.home, 'fake-bin');
  fs.mkdirSync(fakeDir, { recursive: true });
  fs.writeFileSync(path.join(fakeDir, 'systemctl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const after = fakes(t);
  const ok = await SW.runSwitch({
    fs, platform: 'linux', env: { CUTOVER_FAKE_SERVICE_BIN: fakeDir }, run: after.deps.run, listProcesses: after.deps.listProcesses, httpGet: after.deps.httpGet,
    isPortFree: after.deps.isPortFree, sleep: after.deps.sleep, now: after.deps.now, log: after.deps.log,
    nodeBin: after.deps.nodeBin, migrate: after.deps.migrate,
    receipt: after.deps.receipt,
    home: w.home, checkout: w.checkout, legacySource: w.legacySource,
  });
  assert.equal(ok.exitCode, 0, JSON.stringify(ok.refusals));
  const ranSystemctl = after.runCalls.filter(([cmd]) => path.basename(cmd) === 'systemctl');
  assert.equal(ranSystemctl.length >= 1, true);
  assert.equal(ranSystemctl.every(([cmd]) => path.isAbsolute(cmd) && cmd.startsWith(fakeDir)), true, 'only the fake, by absolute path');
});

test('a verify failure leaves the journal at verify-failed and prints the rollback command', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  const logs = [];
  const { deps } = fakes(t, { httpGet: async () => 0, log: (line) => logs.push(line), verifyTimeoutMs: 0 });
  const result = await SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(result.exitCode, 1);
  assert.equal(result.verify.ctm, 0);
  assert.ok(result.refusals.some((line) => line.includes('did not become healthy')));
  assert.ok(result.rollbackCommand.includes('--rollback'));
  assert.ok(logs.some((line) => line.includes('rollback:')));
  const journal = JSON.parse(fs.readFileSync(SW.journalFile(w.home), 'utf8'));
  assert.equal(journal.steps.find((step) => step.name === 'verify').state, 'started', 'verify is left started, never done');
});

test('the port is checked after the legacy stop (quiesce), not at preflight', async (t) => {
  // Preflight with a busy port: no refusal there. The switch now owns the legacy stop, so the port is
  // checked right after it, in quiesce; a busy port there is a refusal (the legacy service did not stop).
  const busy = world(t);
  seedLegacyEnv(busy, `${LEGACY_TOKEN}=x\n`);
  const busyFakes = fakes(t, { isPortFree: async () => false, stopTimeoutMs: 0 });
  const busyResult = await SW.runSwitch({ ...busyFakes.deps, home: busy.home, checkout: busy.checkout, legacySource: busy.legacySource });
  assert.equal(busyResult.exitCode, 1, 'the run stops at quiesce, after the legacy stop');
  assert.deepEqual(busyResult.steps.map((step) => step.name).slice(0, 2), ['preflight', 'quiesce'], 'preflight and quiesce ran');
  assert.equal(busyResult.steps.some((step) => step.name === 'quiesce' && step.failed), true, 'quiesce is the failing step');
  assert.ok(busyResult.refusals.some((line) => line.includes('still in use')), 'naming the port');
  assert.deepEqual(busyFakes.migrateCalls, [], 'the migrator never reads an unproven-quiet source');
  const busyOrder = busyFakes.execCalls.map((call) => call.join(' '));
  assert.ok(busyOrder[0] === `systemctl --user stop ${LEGACY.serviceUnit}`, `the legacy unit stop runs before the port refusal: ${busyOrder.join(' | ')}`);
  // a free port runs the start commands
  const free = world(t);
  seedLegacyEnv(free, `${LEGACY_TOKEN}=x\n`);
  const freeFakes = fakes(t);
  const ok = await SW.runSwitch({ ...freeFakes.deps, home: free.home, checkout: free.checkout, legacySource: free.legacySource });
  assert.equal(ok.exitCode, 0);
  assert.deepEqual(freeFakes.execCalls.at(-1), ['systemctl', '--user', 'enable', '--now', CURRENT.checkoutServiceUnit]);
});

test('status reports the journal without writing anything', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  const empty = await SW.runSwitch({ fs, home: w.home, checkout: w.checkout, legacySource: w.legacySource, verb: 'status', realHome: true, log: () => {} });
  assert.equal(empty.exitCode, 1);
  const { deps } = fakes(t);
  await SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  const logs = [];
  const status = await SW.runSwitch({ fs, home: w.home, checkout: w.checkout, legacySource: w.legacySource, verb: 'status', realHome: true, log: (line) => logs.push(line) });
  assert.equal(status.exitCode, 0);
  assert.equal(status.steps.length, SW.STEPS.length);
  assert.ok(logs.join('\n').includes('verify: done'));
});

test('preflight refuses a dirty checkout', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  const dirty = fakes(t, { run: (cmd) => ({ status: 0, stdout: cmd === 'git' ? ' M file\n' : '' }) });
  const dirtyResult = await SW.runSwitch({ ...dirty.deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(dirtyResult.exitCode, 1);
  assert.ok(dirtyResult.refusals.some((line) => line.includes('uncommitted')));
  assert.equal(fs.existsSync(path.join(w.home, '.config')), false, 'a preflight refusal writes no service file');
  assert.equal(fs.existsSync(path.join(w.checkout, '.env')), false, 'and no .env');
  const journal = JSON.parse(fs.readFileSync(SW.journalFile(w.home), 'utf8'));
  assert.deepEqual(journal.steps.map((step) => step.name), ['preflight'], 'only the refused preflight is recorded');
  assert.equal(journal.steps[0].state, 'started');
});

test('the sandbox refusal list: outside-the-sandbox paths, the real HOME, and marker + --real-home', async (t) => {
  // (a) a path outside realpath(--home) refuses before any write
  const a = world(t);
  fs.writeFileSync(path.join(a.home, SW.SANDBOX_MARKER), '');
  seedLegacyEnv(a, `${LEGACY_TOKEN}=x\n`);
  const outside = path.join(path.dirname(a.home), 'outside-checkout');
  fs.mkdirSync(outside, { recursive: true });
  const { deps: aDeps, execCalls: aExec } = fakes(t, { realHome: false });
  const aResult = await SW.runSwitch({ ...aDeps, home: a.home, checkout: outside, legacySource: a.legacySource });
  assert.equal(aResult.exitCode, 1);
  assert.ok(aResult.refusals.some((line) => line.includes('--checkout') && line.includes('outside the sandbox HOME')), aResult.refusals.join('|'));
  assert.deepEqual(aExec, []);
  assert.equal(fs.existsSync(SW.journalFile(a.home)), false, 'nothing was written');

  // (b) the marker in the real HOME must not unlock effects
  const b = world(t);
  fs.writeFileSync(path.join(b.home, SW.SANDBOX_MARKER), '');
  seedLegacyEnv(b, `${LEGACY_TOKEN}=x\n`);
  const { deps: bDeps, execCalls: bExec } = fakes(t, { realHome: false, userHome: b.home });
  const bResult = await SW.runSwitch({ ...bDeps, home: b.home, checkout: b.checkout, legacySource: b.legacySource });
  assert.equal(bResult.exitCode, 1);
  assert.ok(bResult.refusals.some((line) => line.includes('real HOME')), bResult.refusals.join('|'));
  assert.deepEqual(bExec, []);

  // (c) marker + --real-home is ambiguous
  const c = world(t);
  fs.writeFileSync(path.join(c.home, SW.SANDBOX_MARKER), '');
  seedLegacyEnv(c, `${LEGACY_TOKEN}=x\n`);
  const { deps: cDeps, execCalls: cExec } = fakes(t, { realHome: true });
  const cResult = await SW.runSwitch({ ...cDeps, home: c.home, checkout: c.checkout, legacySource: c.legacySource });
  assert.equal(cResult.exitCode, 1);
  assert.ok(cResult.refusals.some((line) => line.includes('mutually exclusive')), cResult.refusals.join('|'));
  assert.deepEqual(cExec, []);
});

test('--from outside the sandbox HOME is refused too', async (t) => {
  const w = world(t);
  fs.writeFileSync(path.join(w.home, SW.SANDBOX_MARKER), '');
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  const outsideFrom = path.join(path.dirname(w.home), 'outside-home');
  fs.mkdirSync(outsideFrom, { recursive: true });
  const { deps } = fakes(t, { realHome: false });
  const result = await SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, from: outsideFrom });
  assert.equal(result.exitCode, 1);
  assert.ok(result.refusals.some((line) => line.includes('--from') && line.includes('outside the sandbox HOME')), result.refusals.join('|'));
  assert.equal(fs.existsSync(SW.journalFile(w.home)), false);
});

test('--legacy-source outside the sandbox HOME is refused', async (t) => {
  const w = world(t);
  fs.writeFileSync(path.join(w.home, SW.SANDBOX_MARKER), '');
  const outsideLegacy = path.join(path.dirname(w.home), 'outside-legacy');
  fs.mkdirSync(outsideLegacy, { recursive: true });
  const { deps } = fakes(t, { realHome: false });
  const result = await SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: outsideLegacy });
  assert.equal(result.exitCode, 1);
  assert.ok(result.refusals.some((line) => line.includes('--legacy-source') && line.includes('outside the sandbox HOME')), result.refusals.join('|'));
});

test('a dry run plans the whole switch (including the migrator plan) but writes nothing', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=synthetic\nCTM_DATA_DIR=${path.join(w.home, LEGACY.homeDirName, 'data')}\n`);
  const before = snapshotFiles(w.home, w.home);
  const { deps, execCalls, runCalls, migrateCalls } = fakes(t, { realHome: false });
  const result = await SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, dryRun: true });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.steps.map((step) => step.name), [...SW.STEPS]);
  assert.deepEqual(execCalls, [], 'no service command ran');
  assert.equal(runCalls.some(([cmd]) => cmd === 'systemctl' || cmd === 'launchctl'), false);
  // The migrator is called in dry-run mode and its plan is reported.
  assert.deepEqual(migrateCalls.map((call) => call.verb), ['apply']);
  assert.equal(migrateCalls[0].dryRun, true, 'the migrator is asked for its plan, not an apply');
  assert.equal(result.migrate.dryRun, true);
  assert.equal(fs.existsSync(SW.journalFile(w.home)), false, 'the dry run writes no journal');
  assert.deepEqual(snapshotFiles(w.home, w.home), before);
});

test('the CLI wires switch: parseArgs verbs, usage refusals, and exit codes', async (t) => {
  const { parseArgs, UsageError } = require('../lib/args');
  const parsed = parseArgs(['switch', '--checkout', '/co', '--legacy-source', '/ls', '--apply']);
  assert.equal(parsed.command, 'switch');
  assert.equal(parsed.flags.verb, 'apply');
  assert.equal(parsed.flags.checkout, '/co');
  assert.throws(() => parseArgs(['switch', '--legacy-source', '/ls']), (e) => e instanceof UsageError && /--checkout/.test(e.message));
  assert.throws(() => parseArgs(['install', '--checkout', '/co']), (e) => e instanceof UsageError && /only for/.test(e.message));
  assert.throws(() => parseArgs(['switch', '--checkout', '/co', '--finalize']), (e) => e instanceof UsageError && /only for/.test(e.message));
  assert.throws(() => parseArgs(['switch', '--checkout', '/co', '--apply', '--dry-run']), (e) => e instanceof UsageError);

  // Through the real CLI entry: a dry run over a clean git checkout exits 0 and writes nothing. The
  // legacy home sits OUTSIDE --home (its own dir) so the migrator's dry-run plan can resolve --from.
  const childProcess = require('node:child_process');
  const w = world(t);
  childProcess.execFileSync('git', ['init', '-q'], { cwd: w.checkout });
  childProcess.execFileSync('git', ['add', '-A'], { cwd: w.checkout });
  childProcess.execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'x'], { cwd: w.checkout });
  const legacyHome = path.join(w.home, 'legacy', LEGACY.homeDirName);
  fs.mkdirSync(path.join(legacyHome, 'data'), { recursive: true });
  // The migrator validates --legacy-source as a legacy checkout: <legacy product dir>/package.json.
  fs.mkdirSync(path.join(w.legacySource, LEGACY.spellings[8]), { recursive: true });
  fs.writeFileSync(path.join(w.legacySource, LEGACY.spellings[8], 'package.json'), '{}\n');
  const lines = [];
  const { main } = require('../bin/create-memda');
  const code = await main(
    ['switch', '--checkout', w.checkout, '--legacy-source', w.legacySource, '--home', w.home, '--from', legacyHome, '--port', '46531', '--dry-run', '--json'],
    // No host process scan: the dry run's checkout stop would otherwise list every process on the host
    // (an lsof cwd scan on macOS that can outlast its 30 s budget on a loaded host).
    { fs, env: {}, log: (line) => lines.push(line), warn: () => {}, listProcesses: () => [] },
  );
  const payload = JSON.parse(lines[lines.length - 1]);
  assert.equal(code, 0, lines.join('\n'));
  assert.equal(payload.exitCode, 0);
  assert.equal(payload.migrate.dryRun, true);
  assert.equal(fs.existsSync(SW.journalFile(w.home)), false);
  assert.equal(fs.existsSync(path.join(w.home, '.config')), false, 'the dry run installs no service');
});

// `switch --brain-source <path>` forwards the chosen brain to the migrator on EVERY verb it runs,
// and the switch invents no brain of its own -- with neither flag nor stage record it passes null, so the
// migrator's own resolution (and its two-non-empty-brains refusal) is exactly as before.
test('switch --brain-source reaches every runMigrator call, and is null when unnamed', async (t) => {
  const a = twoBrainsLegacyHome(t);
  const { deps, migrateCalls } = fakes(t);
  const result = await SW.runSwitch({ ...deps, home: a.tree.home, checkout: a.tree.checkout, legacySource: a.tree.legacySource, from: a.tree.from, brainSource: a.liveBrain });

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.ok(migrateCalls.length >= 1, 'the switch asked the migrator to apply');
  for (const call of migrateCalls) assert.equal(call.brainSource, a.liveBrain, `${call.verb} carries the chosen brain`);

  // Every verb `runMigrator` can run forwards the same option, through the ONE seam it builds.
  const seen = [];
  const ctx = {
    from: a.tree.from, home: a.tree.home, brand: { legacy: LEGACY, current: CURRENT }, brainSource: a.liveBrain,
    migrate: async (options) => { seen.push(options); return { ok: true, exitCode: 0, refusals: [] }; },
  };
  for (const verb of ['apply', 'rehearse', 'rollback']) await SW.runMigrator(ctx, verb);
  assert.deepEqual(seen.map((options) => options.brainSource), [a.liveBrain, a.liveBrain, a.liveBrain]);

  // Without the flag (and with no stage), the switch passes NO brain (its own fresh home, so the first
  // run's journal cannot make this one resume): the migrator's own two-non-empty-brains refusal stands.
  const b = twoBrainsLegacyHome(t);
  const plain = fakes(t);
  const named = await SW.runSwitch({ ...plain.deps, home: b.tree.home, checkout: b.tree.checkout, legacySource: b.tree.legacySource, from: b.tree.from });
  assert.equal(named.exitCode, 0, JSON.stringify(named.refusals), 'the migrator seam is a stub here; the option is what this asserts');
  assert.equal(plain.migrateCalls[0].brainSource, null, 'the switch invents no brain -- the migrator\'s refusal is unchanged');
});

// `switch --host-map <old>=<new>` (repeatable) forwards every parsed pair to the migrator on
// EVERY verb it runs, through the same `ctx.migrate` seam, and the switch invents no pair of its own.
test('switch --host-map reaches every runMigrator call, and is absent when unnamed', async (t) => {
  const maps = [{ from: 'ingest.example.invalid', to: 'telemetry.example.invalid' }];
  const a = twoBrainsLegacyHome(t);
  const { deps, migrateCalls } = fakes(t);
  const result = await SW.runSwitch({ ...deps, home: a.tree.home, checkout: a.tree.checkout, legacySource: a.tree.legacySource, from: a.tree.from, brainSource: a.liveBrain, hostMaps: maps });

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.ok(migrateCalls.length >= 1, 'the switch asked the migrator to apply');
  for (const call of migrateCalls) assert.deepEqual(call.hostMaps, maps, `${call.verb} carries the host pairs`);

  // Every verb `runMigrator` can run forwards the same option, through the ONE seam it builds.
  const seen = [];
  const ctx = {
    from: a.tree.from, home: a.tree.home, brand: { legacy: LEGACY, current: CURRENT }, hostMaps: maps,
    migrate: async (options) => { seen.push(options); return { ok: true, exitCode: 0, refusals: [] }; },
  };
  for (const verb of ['apply', 'rehearse', 'rollback']) await SW.runMigrator(ctx, verb);
  assert.deepEqual(seen.map((options) => options.hostMaps), [maps, maps, maps]);

  // Unnamed, the switch passes no pair through: the migrator maps nothing it was not told to.
  const b = twoBrainsLegacyHome(t);
  const plain = fakes(t);
  const named = await SW.runSwitch({ ...plain.deps, home: b.tree.home, checkout: b.tree.checkout, legacySource: b.tree.legacySource, from: b.tree.from, brainSource: b.liveBrain });
  assert.equal(named.exitCode, 0, JSON.stringify(named.refusals));
  assert.equal(plain.migrateCalls[0].hostMaps, undefined, 'the switch invents no host pair');
});

// `switch --leave-unadopted-identity` forwards the choice to the migrator on EVERY verb it runs,
// normalized to a boolean; unnamed it is false, so the migrator's own refusal is exactly as before.
test('switch --leave-unadopted-identity reaches every runMigrator call, false when unnamed', async (t) => {
  const a = twoBrainsLegacyHome(t);
  const { deps, migrateCalls } = fakes(t);
  const result = await SW.runSwitch({ ...deps, home: a.tree.home, checkout: a.tree.checkout, legacySource: a.tree.legacySource, from: a.tree.from, brainSource: a.liveBrain, leaveUnadoptedIdentity: true });

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.ok(migrateCalls.length >= 1, 'the switch asked the migrator to apply');
  for (const call of migrateCalls) assert.equal(call.leaveUnadoptedIdentity, true, `${call.verb} carries the choice`);

  const seen = [];
  const ctx = {
    from: a.tree.from, home: a.tree.home, brand: { legacy: LEGACY, current: CURRENT }, leaveUnadoptedIdentity: true,
    migrate: async (options) => { seen.push(options); return { ok: true, exitCode: 0, refusals: [] }; },
  };
  for (const verb of ['apply', 'rehearse', 'rollback']) await SW.runMigrator(ctx, verb);
  assert.deepEqual(seen.map((options) => options.leaveUnadoptedIdentity), [true, true, true]);

  const b = twoBrainsLegacyHome(t);
  const plain = fakes(t);
  const named = await SW.runSwitch({ ...plain.deps, home: b.tree.home, checkout: b.tree.checkout, legacySource: b.tree.legacySource, from: b.tree.from, brainSource: b.liveBrain });
  assert.equal(named.exitCode, 0, JSON.stringify(named.refusals));
  assert.equal(plain.migrateCalls[0].leaveUnadoptedIdentity, false, 'unnamed, the switch leaves the migrator\'s refusal in force');
});

test('--brain-source is accepted for migrate and switch, and refused everywhere else', () => {
  const { parseArgs, UsageError } = require('../lib/args');
  assert.equal(parseArgs(['migrate', '--from', '/a', '--brain-source', '/a/data/brain.db']).flags.brainSource, '/a/data/brain.db');
  const sw = parseArgs(['switch', '--checkout', '/co', '--brain-source', '/a/live-data/brain.db']);
  assert.equal(sw.command, 'switch');
  assert.equal(sw.flags.brainSource, '/a/live-data/brain.db');
  // Every other verb has no legacy brain to name: the flag stays a usage problem there (the verbs that
  // need their own args are given them, so the refusal under test is the brain-source one).
  for (const argv of [
    ['install', '--brain-source', '/a/data/brain.db'],
    ['update', '--brain-source', '/a/data/brain.db'],
    ['start', '--brain-source', '/a/data/brain.db'],
    ['stop', '--brain-source', '/a/data/brain.db'],
    ['status', '--brain-source', '/a/data/brain.db'],
    ['doctor', '--brain-source', '/a/data/brain.db'],
    ['uninstall', '--brain-source', '/a/data/brain.db'],
    ['service', '--checkout', '/co', '--brain-source', '/a/data/brain.db'],
    ['repoint-agents', '--checkout', '/co', '--legacy-checkout', '/lc', '--brain-source', '/a/data/brain.db'],
    ['plugin', '--brain-source', '/a/data/brain.db'],
  ]) {
    assert.throws(
      () => parseArgs(argv),
      (e) => e instanceof UsageError && /--brain-source is only for/.test(e.message),
      `${argv.join(' ')} must refuse --brain-source`,
    );
  }
});

test('darwin: the legacy plist moves into the backup dir (0600) and its undo is durable at started', async (t) => {
  const w = darwinWorld(t, DISTINCT_BRAND);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=synthetic\nCTM_DATA_DIR=${path.join(w.home, LEGACY.homeDirName, 'data')}\n`);
  const { deps, execCalls } = fakes(t, { platform: 'darwin' });
  // The crash seam fires AFTER the service effect but BEFORE 'done': the plist is already moved,
  // and the undo naming both paths must already be on disk.
  const stop = new Error('stop-after:service');
  await assert.rejects(
    SW.runSwitch({ ...deps, brand: DISTINCT_BRAND, home: w.home, checkout: w.checkout, legacySource: w.legacySource, uid: 501, realHome: true, crash: (name) => { if (name === 'service') throw stop; } }),
    (error) => error === stop,
  );
  assert.equal(fs.existsSync(w.plist), false, 'the legacy plist is gone from LaunchAgents');
  assert.equal(fs.readFileSync(w.backup, 'utf8'), w.bytes, 'its bytes moved, unchanged');
  assert.equal(fs.statSync(w.backup).mode & 0o777, 0o600, 'the backup is 0600');
  // The driver's own state dir (a SIBLING of the data home) is user-private, and it is the dir
  // the backup landed in.
  assert.equal(fs.statSync(path.dirname(w.backup)).mode & 0o777, 0o700, 'the state dir is 0700');
  assert.equal(fs.statSync(SW.cutoverDir(w.home)).mode & 0o777, 0o700, 'like the switch journal dir');
  assert.ok(fs.existsSync(w.installed), 'the new plist is installed beside it');
  const record = serviceRecord(w.home);
  assert.equal(record.state, 'started');
  // The original 0644 is recorded with the paths, so the rollback can put back the mode as well
  // as the bytes -- the backup copy itself is 0600.
  assert.deepEqual(record.undo.restorePlist, { path: w.plist, backup: w.backup, mode: 0o644 }, 'the undo names both paths and the original mode');
  assert.deepEqual(execCalls, [['launchctl', 'bootout', `gui/501/${DISTINCT_BRAND.legacy.serviceLabel}`]], 'quiesce stopped the legacy job; the service step ran nothing of its own yet');
});

test('darwin: rollback restores the legacy plist byte for byte BEFORE the migrator re-bootstraps it', async (t) => {
  const w = darwinWorld(t, DISTINCT_BRAND);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=synthetic\nCTM_DATA_DIR=${path.join(w.home, LEGACY.homeDirName, 'data')}\n`);
  const { deps } = fakes(t, { platform: 'darwin' });
  const applied = await SW.runSwitch({ ...deps, brand: DISTINCT_BRAND, home: w.home, checkout: w.checkout, legacySource: w.legacySource, uid: 501, realHome: true });
  assert.equal(applied.exitCode, 0, JSON.stringify(applied.refusals));
  assert.equal(fs.existsSync(w.plist), false, 'applied: the legacy plist is moved aside');
  // The migrator's rollback runs `launchctl bootstrap gui/<uid> <that plist path>` (lib/migrate/index.js:439),
  // so the file has to be back before it is called. Record what it sees, at call time.
  seedMigrateJournal(w.home);
  const seen = [];
  const { deps: rollbackDeps, execCalls } = fakes(t, {
    platform: 'darwin',
    migrate: async (options) => {
      if (options.verb === 'rollback') {
        seen.push({
          plistPresent: fs.existsSync(w.plist),
          bytes: fs.existsSync(w.plist) ? fs.readFileSync(w.plist, 'utf8') : null,
        });
      }
      return { ok: true, exitCode: 0, refusals: [] };
    },
  });
  const rolled = await SW.runSwitch({ ...rollbackDeps, brand: DISTINCT_BRAND, home: w.home, checkout: w.checkout, legacySource: w.legacySource, uid: 501, realHome: true, verb: 'rollback' });
  assert.equal(rolled.exitCode, 0, JSON.stringify(rolled.refusals));
  assert.deepEqual(seen, [{ plistPresent: true, bytes: w.bytes }], 'the migrator rollback found the plist restored, byte for byte');
  assert.equal(fs.readFileSync(w.plist, 'utf8'), w.bytes, 'and it is the legacy job\'s own plist');
  assert.equal(fs.statSync(w.plist).mode & 0o777, 0o644, 'and its ORIGINAL mode, not the backup copy\'s 0600');
  assert.equal(fs.existsSync(w.installed), false, 'the new plist is gone');
  // Every launchctl call went through the INJECTED exec (the fake below) -- a real process would have
  // run this machine's own launchd, which is exactly what the exec indirection exists to prevent.
  // The stability window also reads `launchctl print` twice; the only MUTATING launchctl
  // call is the bootout.
  assert.deepEqual(
    execCalls.filter(([cmd, verb]) => cmd === 'launchctl' && !['print', 'list', 'status'].includes(verb)),
    [['launchctl', 'bootout', `gui/501/${DISTINCT_BRAND.current.serviceLabel}`]],
  );
});

test('darwin, one shared label: the plist is not moved, the kit\'s own backup keeps the bytes', async (t) => {
  // With CURRENT.serviceLabel === LEGACY.serviceLabel (this tools tree by construction, brand.js)
  // the legacy plist IS the file this install writes: the kit backs it up before overwriting and
  // restores it on uninstall, and moving it would move the definition just installed.
  const w = darwinWorld(t, SAME_LABEL_BRAND);
  assert.equal(w.plist, w.installed, 'the two labels name the same file');
  seedLegacyEnv(w, `${LEGACY_TOKEN}=synthetic\nCTM_DATA_DIR=${path.join(w.home, LEGACY.homeDirName, 'data')}\n`);
  const { deps } = fakes(t, { platform: 'darwin' });
  const applied = await SW.runSwitch({ ...deps, brand: SAME_LABEL_BRAND, home: w.home, checkout: w.checkout, legacySource: w.legacySource, uid: 501, realHome: true });
  assert.equal(applied.exitCode, 0, JSON.stringify(applied.refusals));
  assert.ok(fs.existsSync(w.plist), 'the service definition is installed at that path');
  assert.equal(serviceRecord(w.home).undo.restorePlist, undefined, 'nothing to move: the kit owns those bytes');
  assert.equal(fs.existsSync(w.backup), false, 'no separate legacy backup was made');
  seedMigrateJournal(w.home);
  const seen = [];
  const { deps: rollbackDeps } = fakes(t, {
    platform: 'darwin',
    migrate: async (options) => {
      if (options.verb === 'rollback') seen.push(fs.existsSync(w.plist) ? fs.readFileSync(w.plist, 'utf8') : null);
      return { ok: true, exitCode: 0, refusals: [] };
    },
  });
  const rolled = await SW.runSwitch({ ...rollbackDeps, brand: SAME_LABEL_BRAND, home: w.home, checkout: w.checkout, legacySource: w.legacySource, uid: 501, realHome: true, verb: 'rollback' });
  assert.equal(rolled.exitCode, 0, JSON.stringify(rolled.refusals));
  assert.deepEqual(seen, [w.bytes], 'the migrator rollback still finds the legacy bytes in place');
});

// ---- the aux step ------------------------------------------------------------------------------

test('the aux step re-points the legacy-checkout job and reports the manual one', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  const auxWorld = seedAuxJobs(w);
  const { deps, execCalls } = fakes(t);
  const result = await SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  // The prefix-swap job is rewritten in place: the script path now names the new checkout.
  const written = fs.readFileSync(auxWorld.files.rewrite, 'utf8');
  assert.equal(written.includes(auxWorld.scripts.next), true, 'the rewritten unit names the new checkout');
  assert.equal(written.includes(w.legacySource), false, 'and no longer names the legacy checkout');
  // Every command went through the injected exec (the guarded one in production).
  assert.ok(execCalls.some((call) => call.join(' ') === `systemctl --user disable --now ${AUX_REWRITE}`));
  assert.ok(execCalls.some((call) => call.join(' ') === `systemctl --user enable --now ${AUX_REWRITE}`));
  // The data-home job is only stopped and listed -- its definition is untouched and it is NOT started.
  assert.deepEqual(result.aux.manual, [{ id: AUX_MANUAL, reason: MANUAL_REASONS.DATA_HOME }]);
  assert.deepEqual(result.aux.rewrites, [AUX_REWRITE]);
  assert.equal(fs.readFileSync(auxWorld.files.manual, 'utf8').includes(auxWorld.scripts.home), true, 'the manual unit is never rewritten');
  assert.ok(execCalls.some((call) => call.join(' ') === `systemctl --user disable --now ${AUX_MANUAL}`));
  assert.equal(execCalls.some((call) => call.join(' ') === `systemctl --user enable --now ${AUX_MANUAL}`), false);
  // The undo is the PLAN, recorded at 'started' before the effect: JSON-serializable, paths and
  // commands only, no file bytes.
  const record = auxRecord(w.home);
  assert.equal(record.state, 'done');
  assert.equal(record.undo.auxSwitch.steps.length, 2, 'both jobs are in the recorded plan');
  assert.deepEqual(record.undo.auxSwitch.steps.map((step) => step.action), ['rewrite', 'manual']);
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(record.undo.auxSwitch)));
});

test('rollback unwinds the aux step after start and before service', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  const auxWorld = seedAuxJobs(w);
  const before = snapshotFiles(w.home, w.home);
  const first = fakes(t);
  assert.equal((await SW.runSwitch({ ...first.deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource })).exitCode, 0);

  const back = fakes(t);
  const rolled = await SW.runSwitch({ ...back.deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, verb: 'rollback' });
  assert.equal(rolled.exitCode, 0, JSON.stringify(rolled.refusals));
  // The order of the reverse walk, read off the service commands it ran: the start step stops the new
  // job, THEN the aux step puts the machine's other jobs back, THEN the service step re-enables the
  // legacy unit (so nothing is re-enabled while a job still points at the new checkout).
  const order = back.execCalls.map((call) => call.join(' '));
  const startAt = order.indexOf(`systemctl --user disable --now ${CURRENT.checkoutServiceUnit}`);
  const auxAt = order.indexOf(`systemctl --user enable --now ${AUX_REWRITE}`);
  const serviceAt = order.indexOf(`systemctl --user enable ${LEGACY.serviceUnit}`);
  assert.ok(rolled.rolledBack.includes('aux'), 'the aux step was unwound');
  assert.ok(startAt >= 0 && auxAt >= 0 && serviceAt >= 0, `all three undos ran: ${order.join(' | ')}`);
  assert.ok(startAt < auxAt, `start unwinds before aux: ${order.join(' | ')}`);
  assert.ok(auxAt < serviceAt, `aux unwinds before service: ${order.join(' | ')}`);
  assert.ok(order.indexOf(`systemctl --user enable --now ${AUX_MANUAL}`) < auxAt, 'the plan is unwound in reverse order');
  // The legacy definition is back, byte for byte, and the job is enabled again.
  assert.equal(fs.readFileSync(auxWorld.files.rewrite, 'utf8').includes(w.legacySource), true, 'the legacy definition is restored');
  assert.ok(back.execCalls.some((call) => call.join(' ') === `systemctl --user enable --now ${AUX_REWRITE}`), 'the rewritten job is enabled again');
  assert.ok(back.execCalls.some((call) => call.join(' ') === `systemctl --user enable --now ${AUX_MANUAL}`), 'the manual job is enabled again');
  assert.deepEqual(snapshotFiles(w.home, w.home), before, 'the HOME tree is back to its pre-apply state');
});

test('the aux step records its undo before the effect, and a resume keeps the FIRST plan', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  const auxWorld = seedAuxJobs(w);
  const before = snapshotFiles(w.home, w.home);
  const stop = new Error('stop-after:aux');
  const { deps } = fakes(t, { crash: (name) => { if (name === 'aux') throw stop; } });
  await assert.rejects(SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource }), (error) => error === stop);
  const crashed = auxRecord(w.home);
  assert.equal(crashed.state, 'started', 'the effect ran, the step is not done');
  assert.equal(crashed.undo.auxSwitch.steps.length, 2, 'the undo recorded BEFORE the effect is the whole plan');
  assert.equal(fs.readFileSync(auxWorld.files.rewrite, 'utf8').includes(auxWorld.scripts.next), true, 'the effect already happened');

  // The resume re-derives the plan from the world the effect changed: the rewritten job no longer
  // names a legacy root, so the fresh plan has ONE step. markStep keeps the first recorded undo.
  const second = fakes(t);
  const resumed = await SW.runSwitch({ ...second.deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(resumed.exitCode, 0, JSON.stringify(resumed.refusals));
  assert.equal(resumed.aux.jobs, 1, 'the resumed plan sees only the job that still names a legacy root');
  assert.equal(auxRecord(w.home).undo.auxSwitch.steps.length, 2, 'the recorded undo survives the resume');

  // ...and the rollback unwinds the FIRST plan: the rewritten definition comes back.
  const back = fakes(t);
  const rolled = await SW.runSwitch({ ...back.deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, verb: 'rollback' });
  assert.equal(rolled.exitCode, 0, JSON.stringify(rolled.refusals));
  assert.equal(fs.readFileSync(auxWorld.files.rewrite, 'utf8').includes(w.legacySource), true, 'the legacy definition is back');
  assert.deepEqual(snapshotFiles(w.home, w.home), before, 'the HOME tree is back to its pre-apply state');
});

test('a dry run plans the aux step, reports the manual items and writes nothing', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  const auxWorld = seedAuxJobs(w);
  const before = snapshotFiles(w.home, w.home);
  const logs = [];
  const { deps, execCalls } = fakes(t, { realHome: false, log: (line) => logs.push(line) });
  const result = await SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, dryRun: true });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.deepEqual(result.aux.manual, [{ id: AUX_MANUAL, reason: MANUAL_REASONS.DATA_HOME }], 'the checklist is reported on a dry run too');
  assert.deepEqual(result.aux.rewrites, [AUX_REWRITE]);
  assert.equal(fs.readFileSync(auxWorld.files.rewrite, 'utf8').includes(w.legacySource), true, 'the definition is untouched');
  assert.deepEqual(execCalls, [], 'no service command ran');
  assert.ok(logs.some((line) => line.includes(`would rewrite ${AUX_REWRITE}`)), 'the rewrite is reported');
  assert.ok(logs.some((line) => line.includes('would manual') && line.includes(AUX_MANUAL)), 'the manual job is reported');
  assert.deepEqual(snapshotFiles(w.home, w.home), before, 'nothing under HOME was written');
});

test('linux: the legacy unit stays on disk and no plist undo is recorded', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=synthetic\nCTM_DATA_DIR=${path.join(w.home, LEGACY.homeDirName, 'data')}\n`);
  const unit = path.join(w.home, '.config', 'systemd', 'user', LEGACY.serviceUnit);
  fs.mkdirSync(path.dirname(unit), { recursive: true });
  const bytes = '[Unit]\nDescription=the legacy install\n[Service]\nEnvironmentFile=-/legacy/checkout/.env\n';
  fs.writeFileSync(unit, bytes);
  const { deps } = fakes(t);
  const result = await SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(fs.readFileSync(unit, 'utf8'), bytes, 'the legacy unit is only disabled, never moved');
  assert.equal(serviceRecord(w.home).undo.restorePlist, undefined, 'linux records no plist undo');
});

// The per-instance relay client job: its program runs from the NEW checkout (outside the legacy data
// home) and its only legacy references are the data-home paths in its args. The switch must re-point
// those and stop -> rewrite -> start the job like any rewrite (so the loaded definition is the new
// one), and name it in `result.aux`.
const RELAY_UNIT = 'ctm-relay-client-0f1e2d3c4b5a.service';

function seedRelayJob(w) {
  const bin = path.join(w.checkout, 'plugins', 'relay', 'bin', 'ctm-relay-client.js');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '// relay client\n');
  const legacyHome = path.join(w.home, LEGACY.homeDirName);
  const unitDir = path.join(w.home, '.config', 'systemd', 'user');
  fs.mkdirSync(unitDir, { recursive: true });
  const file = path.join(unitDir, RELAY_UNIT);
  fs.writeFileSync(file, [
    '[Service]',
    'Type=simple',
    `ExecStart=/opt/node/bin/node ${bin} run --config ${legacyHome}/data/relay/client/tunnel.json --ingress ${legacyHome}/data/relay/ingress.sock`,
    '',
  ].join('\n'));
  return { file, bin, legacyHome, newDataHome: path.join(w.home, CURRENT.homeDirName) };
}

test('the aux step re-points the per-instance relay client and restarts it', async (t) => {
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  const relay = seedRelayJob(w);
  const { deps, execCalls } = fakes(t);
  const result = await SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  // The plan output NAMES it, distinctly from the other rewrites.
  assert.deepEqual(result.aux.relayClients, [RELAY_UNIT]);
  assert.ok(result.aux.rewrites.includes(RELAY_UNIT));
  // Stopped, rewritten and started again like any rewrite, so the service manager reloads the
  // definition it had loaded rather than serving the stale OLD ExecStart.
  const ran = (line) => execCalls.some((call) => call.join(' ') === line);
  assert.ok(ran(`systemctl --user disable --now ${RELAY_UNIT}`), 'the job is stopped');
  assert.ok(ran('systemctl --user daemon-reload'), 'the definition is reloaded');
  assert.ok(ran(`systemctl --user enable --now ${RELAY_UNIT}`), 'the job is started again');
  // The data-home paths are re-pointed; the program path is untouched.
  const written = fs.readFileSync(relay.file, 'utf8');
  assert.ok(written.includes(path.join(relay.newDataHome, 'data', 'relay', 'client', 'tunnel.json')));
  assert.ok(written.includes(relay.bin));
  assert.ok(!written.includes(relay.legacyHome));
});
