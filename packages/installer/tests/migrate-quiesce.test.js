'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
const brandFixture = require('./helpers/legacy-brand-fixture');

// The
// legacy service is quiesced BEFORE the snapshot and PROVEN quiet after it.
//
// The failure this file pins: the legacy job used to be stopped in step 8, i.e. after the
// snapshot, and the only guard was a one-time preflight pid check. An operator who killed CTM instead
// of stopping the unit (or a crash) left a supervisor with `Restart=on-failure` / `KeepAlive` free to
// bring the server straight back during steps 2-7, and every write after the snapshot was silently
// missing from the copy.
//
// The three cases below, driven through the real migrator entry point (`runMigrate`) with every
// system seam injected:
//   * a supervisor that restarts the source mid-run -- modelled as a write to a source DB between
//          the snapshot and verify-dbs -- fails with exit 1, naming the database.
//   * under --sandbox the RECORDED command list shows the legacy stop BEFORE the snapshot step.
//   * a killed-not-stopped source (live supervisor, dead pid) is refused at quiesce by the
//          probe's supervisor reading.
//
// Safety: no service is stopped or started, no launchctl/systemctl is spawned, no port is contacted
// and the machine's own HOME is never touched -- every command goes through the injected exec seam and
// every fixture lives under os.tmpdir().

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const Journal = require('../lib/migrate/journal');
const { CURRENT, LEGACY } = require('../lib/brand');
const { tmpDir, stoppedCheckout } = require('./helpers');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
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

// A synthetic legacy install whose every table comes from the committed manifest, so the census is
// clean by construction (the same shape tests/migrate-rehearse.test.js builds): a data dir with one
// engine DB, the machine's own HOME stands in as another temp dir and is never written to.
function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-quiesce-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');

  const sourceHome = path.join(base, 'alice');
  const sourceRoot = path.join(sourceHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  const machineHome = path.join(base, 'bob'); // the "real HOME" this run migrates into and must own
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
    launch_json: JSON.stringify({ briefPath: `${sourceRoot}/data/brief.md`, cwd: `${sourceRoot}/work` }),
    runtime_json: JSON.stringify({ touched_paths: [], progress: [] }),
    generation: 1,
    hide_at: '',
  });
  core.close();

  write(path.join(sourceRoot, 'live-data', 'state.json'), '{ "ok": true }\n');
  write(path.join(sourceRoot, 'mcp-gateway.json'), `${JSON.stringify({ mcpServers: { [LEGACY.spellings[11]]: { command: 'node', cwd: `${sourceRoot}/bin` } } })}\n`);
  write(path.join(sourceRoot, '.machine-id'), 'machine-1\n');
  write(path.join(sourceRoot, 'logs', 'ctm.log'), 'skip me\n');
  // The legacy `.env` states both default-changed settings explicitly, so a real (unsandboxed)
  // `--apply` is a complete plan and does not refuse at the plan stage for an `assumed-default` pin.
  // TEST-NET hosts only; nothing here resolves or connects.
  write(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');
  // A stale pid file: the recorded pid is above every pid_max, so `kill(pid, 0)` says ESRCH. This is
  // The "dead pid" case -- what is still up is the SUPERVISOR, not the process.
  write(path.join(dataDir, 'memda.pid'), '2147483646\n');
  return { base, sourceHome, sourceRoot, dataDir, machineHome };
}

const targetRootOf = (f) => path.join(f.machineHome, CURRENT.homeDirName);
const targetDataDirOf = (f) => path.join(targetRootOf(f), 'data');
const journalOf = (f) => Journal.readJournal(targetRootOf(f));

// The integrations contract, faked: this file is about the quiesce step, so nothing here writes a
// client binding.
const fakeIntegrations = () => ({
  planIntegrations: () => ({ items: [], refusals: [] }),
  applyIntegrations: () => ({ applied: [], backedUp: [] }),
  finalizeIntegrations: () => ({ removed: [] }),
  rollbackIntegrations: () => ({ restored: [] }),
});

// The service layer, faked: startService is only reached when the target has a checkout, which this
// fixture never has.
const fakeService = () => ({
  startService: async () => ({ running: true, pid: 4242 }),
  stopService: async () => ({ stopped: true }),
});

// A full --apply with every system seam faked. `homedir` is the fixture's own HOME, so the
// live-machine guard is satisfied without --sandbox and the real system is still never reached. The
// platform is pinned to linux so the supervisor command shape is the same on every host (`systemctl
// --user is-active <unit>`); darwin's own shape is pinned by the serviceDownProbe tests.
const applyOptions = (f, extra = {}) => ({
  from: f.sourceRoot,
  home: f.machineHome,
  verb: 'apply',
  homedir: f.machineHome,
  platform: 'linux',
  integrations: fakeIntegrations(),
  service: fakeService(),
  log: () => {},
  ...stoppedCheckout(path.dirname(f.machineHome)),
  ...extra,
});

// ---------------------------------------------------------------------------------------------
// The legacy stop is recorded BEFORE the snapshot step
// ---------------------------------------------------------------------------------------------

test('a sandboxed --apply records the legacy stop BEFORE the snapshot step', async (t) => {
  const f = fixture(t);
  // No injected exec: the run installs its own recording exec under --sandbox, which is exactly the
  // "recorded command list" is about. Nothing is spawned.
  const result = await runMigrate(applyOptions(f, { sandbox: true }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(result.ok, true, result.refusals.join('; '));

  // The journal's own order: quiesce, then snapshot. That order is the fix.
  const names = journalOf(f).steps.map((step) => step.name);
  assert.ok(names.includes('quiesce'), `the journal records the quiesce step: ${names.join(', ')}`);
  assert.ok(names.indexOf('quiesce') < names.indexOf('snapshot'), `quiesce precedes snapshot: ${names.join(', ')}`);

  // And the run's own two views of the stop: the command it ran, and the recorded command list.
  const stop = result.quiesce.legacy.stop;
  assert.ok(stop && stop.file, `the legacy stop command is resolved: ${JSON.stringify(result.quiesce.legacy)}`);
  assert.ok(result.quiesce.legacy.label, 'the stop names the legacy job');
  assert.ok(stop.args.includes(result.quiesce.legacy.label), JSON.stringify(stop));

  const recorded = result.service.execCalls || [];
  assert.ok(recorded.length >= 1, 'the sandbox run recorded the commands it would have run');
  assert.equal(recorded[0].file, stop.file, `the FIRST recorded command is the legacy stop: ${JSON.stringify(recorded)}`);
  assert.deepEqual(recorded[0].args, stop.args);
  assert.equal(recorded.some((call) => call.args.includes('is-active')), false, 'a sandboxed run never asks a supervisor');

  // Nothing under the source was touched, and the migrated copy is where it belongs.
  assert.equal(fs.existsSync(path.join(targetDataDirOf(f), 'core.db')), true);
});

// ---------------------------------------------------------------------------------------------
// The source moves between the snapshot and verify-dbs
// ---------------------------------------------------------------------------------------------

test('a write to a source DB between snapshot and verify-dbs refuses (exit 1) naming the DB', async (t) => {
  const f = fixture(t);
  const sourceDb = path.join(f.dataDir, 'core.db');
  // The crash seam fires once the step's record is durable, i.e. exactly between the snapshot and the
  // steps that follow it: this is the supervisor restart, modelled as the write it produces.
  const result = await runMigrate(applyOptions(f, {
    sandbox: true,
    crash: (name) => {
      if (name !== 'snapshot') return;
      const db = new DatabaseSync(sourceDb);
      db.exec("INSERT INTO worker_sessions (ctm_session_id, agent) VALUES ('s2', 'claude')");
      db.close();
    },
  }));

  assert.equal(result.exitCode, 1, `expected a refusal: ${result.refusals.join('; ')}`);
  assert.equal(result.ok, false);
  assert.match(result.refusals.join('\n'), /core\.db/, 'the refusal names the database');
  assert.match(result.refusals.join('\n'), /changed while it was being migrated/);
  assert.equal(result.partial, true, 'the target keeps what it wrote; the journal says where it stopped');
  // The refusal is not a pass on the DB it could not trust.
  assert.notEqual(Journal.isStepDone(journalOf(f), 'verify-dbs'), true, 'verify-dbs is not journaled done');
});

test('a supervisor that brings the source back is caught by the post-verify probe re-read', async (t) => {
  const f = fixture(t);
  // The supervisor reading flips the way a restart policy makes it flip: down when the stop is
  // checked, up again by the time the DBs have been verified. A live last-verify probe must refuse.
  let isActive = 0;
  const exec = (file, args = []) => {
    if (args.includes('is-active')) {
      isActive += 1;
      return { status: 0, stdout: isActive === 1 ? 'inactive\n' : 'active\n', stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  const result = await runMigrate(applyOptions(f, { exec }));

  assert.equal(isActive, 2, 'the supervisor is read at quiesce and again after verify-dbs');
  assert.equal(result.exitCode, 1, `expected a refusal: ${result.refusals.join('; ')}`);
  assert.match(result.refusals.join('\n'), /came back up during the migration/);
  assert.equal(result.quiesce.probe.down, true, 'the check passed when the stop was made');
  assert.equal(result.quiesce.afterProbe.supervisor.running, true, 'and failed on the re-read');
});

// ---------------------------------------------------------------------------------------------
// A killed-not-stopped source (live supervisor, dead pid)
// ---------------------------------------------------------------------------------------------

test('a live supervisor with a dead pid is refused AT QUIESCE, naming what is still up', async (t) => {
  const f = fixture(t);
  // The operator killed CTM instead of stopping the unit: the recorded pid is gone (the fixture
  // writes 2147483646, above every pid_max) but the supervisor still reports the job as active.
  const exec = (file, args = []) => (args.includes('is-active')
    ? { status: 0, stdout: 'active\n', stderr: '' }
    : { status: 0, stdout: '', stderr: '' });
  const result = await runMigrate(applyOptions(f, { exec }));

  assert.equal(result.exitCode, 1, `expected a refusal: ${result.refusals.join('; ')}`);
  assert.equal(result.ok, false);
  assert.equal(result.quiesce.probe.down, false, 'the down-check did not pass');
  assert.equal(result.quiesce.probe.process.alive, false, 'the pid was dead');
  assert.equal(result.quiesce.probe.supervisor.running, true, 'the supervisor reading is what refused');
  assert.match(result.refusals.join('\n'), /still up/);
  assert.match(result.refusals.join('\n'), /supervisor still reports/);
  assert.ok(result.refusals.join('\n').includes(result.quiesce.legacy.label), 'the refusal names the job');

  // The refusal is at the quiesce step, i.e. BEFORE anything was copied: no target data dir.
  assert.equal(fs.existsSync(targetDataDirOf(f)), false, 'nothing was copied');
  const journal = journalOf(f);
  assert.equal(Journal.stepState(journal, 'quiesce'), 'started', 'journaled started, never done');
  assert.equal(Journal.isStepDone(journal, 'snapshot'), false, 'the snapshot was never reached');
  assert.equal(fs.existsSync(Journal.lockPath(targetRootOf(f))), false, 'the refused run released its lock');
});

// ---------------------------------------------------------------------------------------------
// Timing: the fingerprints are taken AFTER the legacy stop, and they live in the journal
// ---------------------------------------------------------------------------------------------

test('the stop itself changes the source (a shutdown checkpoint) and the apply still succeeds', async (t) => {
  const f = fixture(t);
  const sourceDb = path.join(f.dataDir, 'core.db');
  // A real shutdown checkpoints SQLite: the `-wal` the writer left behind shrinks away. The file
  // shrinks/vanishes during the STOP, i.e. after the run has started and before anything is read --
  // a fingerprint taken before the stop (the old code) would refuse every real apply.
  fs.writeFileSync(`${sourceDb}-wal`, 'wal-bytes\n');
  const exec = (file, args = []) => {
    if (args.includes('stop')) fs.rmSync(`${sourceDb}-wal`, { force: true }); // the checkpoint
    if (args.includes('is-active')) return { status: 0, stdout: 'inactive\n', stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  const result = await runMigrate(applyOptions(f, { exec }));

  assert.equal(result.exitCode, 0, `the checkpoint must not look like a writer: ${result.refusals.join('; ')}`);
  assert.equal(result.ok, true, result.refusals.join('; '));
  assert.equal(result.quiesce.stopped.status, 0, 'the fake stop really ran');
  assert.equal(fs.existsSync(`${sourceDb}-wal`), false, 'the fake stop really ran');
  // The fingerprints the run compares against were taken after it, so the source reads still.
  assert.equal(fs.existsSync(targetDataDirOf(f) + '/core.db'), true);
});

test('a resumed run compares against the fingerprints its OWN quiesce journaled (a write in between refuses)', async (t) => {
  const f = fixture(t);
  const sourceDb = path.join(f.dataDir, 'core.db');
  // Die exactly at the quiesce boundary: the step's record (with its fingerprints) is durable.
  const crashed = await runMigrate(applyOptions(f, {
    sandbox: true,
    crash: (name) => { if (name === 'quiesce') throw new Error('injected crash after quiesce'); },
  }));
  assert.equal(crashed.exitCode, 3, `a crash after quiesce is an internal error: ${crashed.refusals.join('; ')}`);
  const journal = journalOf(f);
  assert.equal(Journal.isStepDone(journal, 'quiesce'), true, 'the step is journaled done');
  assert.ok(Array.isArray(journal.quiesce && journal.quiesce.fingerprints), 'the fingerprints are stored in the journal');
  assert.ok(journal.quiesce.fingerprints.some((entry) => entry.src === sourceDb), 'and they name the source DB');

  // A write between the killed run and the resume: only a check against the JOURNALED fingerprints
  // can see it (a resumed run that took fresh ones would read the new state as "unchanged").
  const db = new DatabaseSync(sourceDb);
  db.exec("INSERT INTO worker_sessions (ctm_session_id, agent) VALUES ('s2', 'claude')");
  db.close();

  const resumed = await runMigrate(applyOptions(f, { sandbox: true }));
  assert.equal(resumed.exitCode, 1, `the resumed run must refuse: ${resumed.refusals.join('; ')}`);
  assert.equal(resumed.ok, false);
  assert.match(resumed.refusals.join('\n'), /core\.db/, 'the refusal names the database');
  assert.match(resumed.refusals.join('\n'), /changed while it was being migrated/);
});

test('a resumed run whose journal predates the fingerprints refuses instead of skipping the check', async (t) => {
  const f = fixture(t);
  const crashed = await runMigrate(applyOptions(f, {
    sandbox: true,
    crash: (name) => { if (name === 'quiesce') throw new Error('injected crash after quiesce'); },
  }));
  assert.equal(crashed.exitCode, 3);
  // An OLD journal: the same finished quiesce step, with nothing stored for the quiet check.
  const targetRoot = targetRootOf(f);
  const journal = Journal.readJournal(targetRoot);
  delete journal.quiesce;
  Journal.writeJournal(targetRoot, journal);

  const resumed = await runMigrate(applyOptions(f, { sandbox: true }));
  assert.equal(resumed.exitCode, 1, resumed.refusals.join('; '));
  assert.match(resumed.refusals.join('\n'), /records the quiesce step as done but stores no source fingerprints/);
  assert.ok(resumed.refusals.join('\n').includes(Journal.journalPath(targetRoot)), 'the refusal names the journal');
});

test('a closed port, a gone pid and a stopped supervisor read down and the apply proceeds', async (t) => {
  const f = fixture(t);
  const exec = (file, args = []) => (args.includes('is-active')
    ? { status: 0, stdout: 'inactive\n', stderr: '' }
    : { status: 0, stdout: '', stderr: '' });
  const result = await runMigrate(applyOptions(f, { exec, portOpen: () => false }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(result.quiesce.probe.down, true);
  assert.deepEqual(result.quiesce.probe.supervisor.command.args, ['--user', 'is-active', result.quiesce.legacy.label]);
});

test('an open port alone is refused, naming the port', async (t) => {
  const f = fixture(t);
  const exec = (file, args = []) => (args.includes('is-active')
    ? { status: 0, stdout: 'inactive\n', stderr: '' }
    : { status: 0, stdout: '', stderr: '' });
  // Nothing asks a real port: the reading is the caller's to inject, and this one says "still up".
  const result = await runMigrate(applyOptions(f, { exec, port: 3999, portOpen: (port) => port === 3999 }));

  assert.equal(result.exitCode, 1);
  assert.equal(result.quiesce.probe.port.open, true);
  assert.match(result.refusals.join('\n'), /port 3999 still answers/);
});

// The whole-tree quiet check (source-walk.js). The DB fingerprints miss a non-DB file another writer
// (a still-running agent session's hook, a plugin CLI) changes during the copy; the switch's apply is the
// only quiesced proof, so after verify-files it walks the whole source again and any change refuses.
function aSourceFile(f) {
  const stack = [f.dataDir];
  while (stack.length) {
    const dir = stack.pop();
    for (const name of fs.readdirSync(dir).sort()) {
      const abs = path.join(dir, name);
      const st = fs.lstatSync(abs);
      if (st.isDirectory()) stack.push(abs);
      else if (st.isFile() && !/\.db(-wal|-shm)?$/.test(name)) return abs;
    }
  }
  throw new Error('the fixture holds no non-DB file');
}

test('the whole-tree check: a non-DB source file written after the file step refuses (exit 1), naming it', async (t) => {
  const f = fixture(t);
  const victim = aSourceFile(f);
  const late = path.join(f.dataDir, 'spooled-after-the-stop.jsonl');
  const result = await runMigrate(applyOptions(f, {
    sandbox: true,
    crash: (name) => {
      if (name !== 'transform-files') return;
      fs.appendFileSync(victim, 'written after the snapshot\n');
      fs.writeFileSync(late, '{}\n');
    },
  }));
  assert.equal(result.exitCode, 1, `expected a refusal: ${result.refusals.join('; ')}`);
  assert.equal(result.partial, true);
  const text = result.refusals.join('\n');
  assert.match(text, /the source changed after the services were stopped \(2 path\(s\)\)/);
  const rel = (abs) => path.relative(f.sourceRoot, abs).split(path.sep).join('/');
  assert.ok(text.includes(rel(victim)) && text.includes(rel(late)), text);
  assert.notEqual(Journal.isStepDone(journalOf(f), 'verify-files'), true, 'verify-files is not journaled done');
});

test('the whole-tree check: an unchanged source passes, and a resumed run compares the journaled digest', async (t) => {
  const f = fixture(t);
  const clean = await runMigrate(applyOptions(f, { sandbox: true }));
  assert.equal(clean.exitCode, 0, clean.refusals.join('; '));

  const g = fixture(t);
  const crashed = await runMigrate(applyOptions(g, {
    sandbox: true,
    crash: (name) => { if (name === 'quiesce') throw new Error('injected crash after quiesce'); },
  }));
  assert.equal(crashed.exitCode, 3);
  const journal = journalOf(g);
  assert.ok(journal.quiesce.tree && journal.quiesce.tree.entries > 0 && /^[0-9a-f]{64}$/.test(journal.quiesce.tree.sha256), 'the digest is journaled');
  fs.appendFileSync(aSourceFile(g), 'written between the killed run and the resume\n');
  const resumed = await runMigrate(applyOptions(g, { sandbox: true }));
  assert.equal(resumed.exitCode, 1, `the resumed run must refuse: ${resumed.refusals.join('; ')}`);
  assert.match(resumed.refusals.join('\n'), /resumed run: \d+ entries now, \d+ at the snapshot/);
});

// ---------------------------------------------------------------------------------------------
// The legacy CHECKOUT's workers (quiesce-checkout.js): the session-host pools
// and the MCP gateway outlive the service stop, so the quiesce step stops them through the shared
// routine (lib/cutover/checkout-helpers.js) right after the service stop and before the down-check
// and the fingerprints, and refuses to snapshot unless it says stopped. Synthetic pids and a fake
// process table only: nothing real is listed, signalled or bound.
// ---------------------------------------------------------------------------------------------

const { stopLegacyCheckout, loadStopCheckout } = require('../lib/migrate/quiesce-checkout');

const stoppedSupervisor = (order) => (file, args = []) => {
  order.push(`exec ${args.join(' ')}`);
  return args.includes('is-active') ? { status: 0, stdout: 'inactive\n', stderr: '' } : { status: 0, stdout: '', stderr: '' };
};

// One pool worker in its own scope, a child of it in that scope, an unrelated process, and (optionally)
// an owner shell working inside the checkout. `stubborn` pids ignore every signal.
function processTable(root, { shell = false, stubborn = [], order = [] } = {}) {
  const alive = new Set([5101, 5102, 5103, ...(shell ? [5104] : [])]);
  const scope = '0::/app.slice/example-host-pool-5101.scope\n';
  const all = [
    { pid: 5101, ppid: 1, argv: ['node', path.join(root, brandFixture.ctmDir, 'workers', 'host-pool.js')], cwd: '/', cgroup: scope },
    { pid: 5102, ppid: 5101, argv: ['bash'], cwd: '/', cgroup: scope },
    { pid: 5103, ppid: 1, argv: ['node', '/elsewhere/server.js'], cwd: '/', cgroup: '0::/user.slice\n' },
    { pid: 5104, ppid: 1, argv: ['bash'], cwd: root, cgroup: '0::/user.slice\n' },
  ];
  const signals = [];
  const ctx = {
    listProcesses: () => { order.push('list'); return all.filter(({ pid }) => alive.has(pid)); },
    signal: (pid, sig) => {
      if (sig === 0) {
        if (!alive.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
        return;
      }
      signals.push([pid, sig]);
      if (!stubborn.includes(pid)) alive.delete(pid);
    },
    sleep: async () => {},
    isPortFree: async () => true,
    helperStopMs: 0,
  };
  return { ctx, signals, alive };
}

function legacyCheckoutDir(f) {
  const root = path.join(f.base, 'legacy-tools');
  fs.mkdirSync(path.join(root, brandFixture.ctmDir, 'workers'), { recursive: true });
  return root;
}

test('checkout stop: a real --apply stops the workers, their scope and descendants after the service stop and before the down-check', async (t) => {
  const f = fixture(t);
  const root = legacyCheckoutDir(f);
  const order = [];
  const table = processTable(root, { order });
  const result = await runMigrate(applyOptions(f, { exec: stoppedSupervisor(order), portOpen: () => false, legacyCheckout: root, checkoutCtx: table.ctx }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(result.quiesce.checkout.stopped, true);
  assert.deepEqual(result.quiesce.checkout.found.map(({ pid }) => pid).sort(), [5101, 5102]);
  assert.deepEqual(table.signals, [[5101, 'SIGTERM'], [5102, 'SIGTERM']], 'the unrelated process is never signalled');
  const stop = order.findIndex((line) => line.startsWith('exec') && !line.includes('is-active'));
  const list = order.indexOf('list');
  const probe = order.findIndex((line) => line.includes('is-active'));
  assert.ok(stop >= 0 && stop < list && list < probe, `service stop, then the checkout, then the down-check: ${order.join(' | ')}`);
  assert.ok(Journal.isStepDone(journalOf(f), 'quiesce'));
});

test('checkout stop: a worker that survives SIGKILL refuses the snapshot, naming the pid', async (t) => {
  const f = fixture(t);
  const root = legacyCheckoutDir(f);
  const table = processTable(root, { stubborn: [5101] });
  const result = await runMigrate(applyOptions(f, { exec: stoppedSupervisor([]), portOpen: () => false, legacyCheckout: root, checkoutCtx: table.ctx }));

  assert.equal(result.exitCode, 1, `expected a refusal: ${result.refusals.join('; ')}`);
  assert.match(result.refusals.join('\n'), /refusing to snapshot: the legacy checkout .* is not stopped: still running after SIGKILL: pid 5101/);
  assert.deepEqual(table.signals.filter(([pid]) => pid === 5101).map(([, sig]) => sig), ['SIGTERM', 'SIGKILL']);
  const journal = journalOf(f);
  assert.equal(Journal.isStepDone(journal, 'quiesce'), false, 'quiesce is not journaled done');
  assert.equal(Journal.isStepDone(journal, 'snapshot'), false, 'no snapshot');
  assert.equal(fs.existsSync(path.join(targetDataDirOf(f), 'core.db')), false, 'no database was written');
});

test('checkout stop: an owner shell working inside the checkout refuses the snapshot and is never signalled', async (t) => {
  const f = fixture(t);
  const root = legacyCheckoutDir(f);
  const table = processTable(root, { shell: true });
  const result = await runMigrate(applyOptions(f, { exec: stoppedSupervisor([]), portOpen: () => false, legacyCheckout: root, checkoutCtx: table.ctx }));

  assert.equal(result.exitCode, 1, `expected a refusal: ${result.refusals.join('; ')}`);
  assert.match(result.refusals.join('\n'), /is not stopped: process\(es\) still working inside .*: 5104 \(bash\)/);
  assert.equal(table.signals.some(([pid]) => pid === 5104), false, "an owner's shell is the owner's to close");
  assert.equal(Journal.isStepDone(journalOf(f), 'snapshot'), false);
});

test('checkout stop: a sandboxed --apply (the rehearsal) lists what a real run would stop and signals nothing', async (t) => {
  const f = fixture(t);
  const root = legacyCheckoutDir(f);
  const table = processTable(root);
  table.ctx.signal = (pid, sig) => { throw new Error(`a sandbox signalled ${pid} ${sig}`); };
  const result = await runMigrate(applyOptions(f, { sandbox: true, legacyCheckout: root, checkoutCtx: table.ctx }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(result.quiesce.checkout.sandbox, true);
  assert.equal(result.quiesce.checkout.stopped, null, 'a listing proves nothing stopped');
  assert.deepEqual(result.quiesce.checkout.found.map(({ pid }) => pid).sort(), [5101, 5102]);
});

test('checkout stop fails closed: no checkout named, or the shared routine missing, refuses a real run', async (t) => {
  const f = fixture(t);
  const unnamed = await runMigrate(applyOptions(f, { exec: stoppedSupervisor([]), portOpen: () => false, legacyCheckout: undefined, checkoutCtx: undefined }));
  assert.equal(unnamed.exitCode, 1);
  assert.match(unnamed.refusals.join('\n'), /refusing to snapshot: no --legacy-source names the legacy checkout/);
  assert.equal(Journal.isStepDone(journalOf(f), 'snapshot'), false);

  const missing = await stopLegacyCheckout({ root: '/nowhere', sandbox: false, stopCheckout: null });
  assert.match(missing.refusal, /shared checkout stop routine \(packages\/installer\/lib\/cutover\/checkout-helpers\.js\) is missing/);
  const missingInSandbox = await stopLegacyCheckout({ root: '/nowhere', sandbox: true, stopCheckout: null });
  assert.ok(missingInSandbox.refusal, 'a rehearsal refuses too: the real run would');
  assert.equal((await stopLegacyCheckout({ root: null, sandbox: true, stopCheckout: async () => assert.fail('not called') })).refusal, null);

  const notFound = () => { throw Object.assign(new Error('gone'), { code: 'MODULE_NOT_FOUND' }); };
  assert.equal(loadStopCheckout(notFound), null);
  assert.throws(() => loadStopCheckout(() => { throw new SyntaxError('broken module'); }), /broken module/);
  assert.equal(typeof loadStopCheckout(), 'function', 'the routine ships beside the migrator');
});

// ---------------------------------------------------------------------------------------------
// On darwin the quiesce step HOLDS the legacy brand's no-respawn
// sentinel before it stops the job, and waits for launchd to finish exiting it before the down-check.
// CTM's own SIGTERM recovery helper bootstraps the legacy job straight back otherwise. The sentinel
// lives at `serviceUnit.sentinelPath(<the legacy home>, LEGACY)` -- the same home the legacy STOP
// command is built from, so the two can never name different installs.
// ---------------------------------------------------------------------------------------------

const serviceUnit = require('../lib/service-unit');

const legacySentinel = (f) => serviceUnit.sentinelPath(f.machineHome, LEGACY);

// A darwin service exec. `print` says the job is gone (status 113) once `linger` prints have read it
// loaded -- the `state.lingerPrints` knob the fake manager models. Every call records whether the
// legacy sentinel was on disk at the time, so a test can prove the hold was in place.
function darwinExec(sentinel, { linger = 0 } = {}) {
  const calls = [];
  let prints = 0;
  const exec = (file, args = []) => {
    calls.push({ file, args: [...args], sentinel: fs.existsSync(sentinel) });
    if (args[0] === 'print') {
      prints += 1;
      if (prints <= linger) return { status: 0, stdout: `${LEGACY.serviceLabel} = { state = running }\n`, stderr: '' };
      return { status: 113, stdout: '', stderr: `Could not find service "${LEGACY.serviceLabel}" in domain for user gui: ${process.getuid()}\n` };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  exec.calls = calls;
  exec.prints = () => prints;
  return exec;
}

test('a darwin --apply holds the legacy sentinel before the stop, and it lasts the run', async (t) => {
  const f = fixture(t);
  const sentinel = legacySentinel(f);
  assert.equal(fs.existsSync(sentinel), false, 'nothing is held before the run');
  const exec = darwinExec(sentinel);
  const result = await runMigrate(applyOptions(f, { platform: 'darwin', exec }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(result.ok, true, result.refusals.join('; '));
  // The hold is recorded on the result and in the journal, sharing the sentinel path.
  assert.deepEqual(result.quiesce.respawnHold, { path: sentinel, preexisting: false });
  assert.deepEqual(journalOf(f).quiesce.respawnHold, { path: sentinel, preexisting: false });
  // It was in place when the stop ran, and still is at the end of the run: the legacy job must not
  // come back while -- and after -- the source is copied.
  const bootout = exec.calls.find((call) => call.args[0] === 'bootout');
  assert.ok(bootout, 'the legacy job was booted out');
  assert.equal(bootout.sentinel, true, 'the sentinel existed at bootout time');
  assert.equal(fs.existsSync(sentinel), true, 'the hold outlives the run');
});

test('a --sandbox rehearsal holds nothing (it executes no command)', async (t) => {
  const f = fixture(t);
  const sentinel = legacySentinel(f);
  const result = await runMigrate(applyOptions(f, { sandbox: true, platform: 'darwin' }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(result.quiesce.respawnHold, undefined, 'a rehearsal writes no sentinel');
  assert.equal(fs.existsSync(sentinel), false);
});

test('a linger of N prints is polled through before the probe reads down', async (t) => {
  const f = fixture(t);
  const sentinel = legacySentinel(f);
  let clock = 0;
  const exec = darwinExec(sentinel, { linger: 3 });
  const result = await runMigrate(applyOptions(f, {
    platform: 'darwin', exec, portOpen: () => false, nowMs: () => clock, sleep: async (ms) => { clock += ms; },
  }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(result.quiesce.probe.down, true, 'the probe reads down only after the linger is spent');
  // 3 lingering reads, the read that finds it gone (the wait), then the quiesce down-check and its
  // post-verify re-read. A run that skipped the wait would read status 0 on its FIRST probe print and
  // refuse; this one polls through the linger.
  assert.equal(exec.prints(), 6, `the wait polled through the linger: ${JSON.stringify(exec.calls)}`);
  const order = exec.calls.map((call) => call.args[0]);
  assert.deepEqual(order.slice(0, 5), ['bootout', 'print', 'print', 'print', 'print']);
  assert.equal(order.filter((verb) => verb === 'print').length, 6, '4 wait reads, the quiesce probe and its post-verify re-read');
});

test('a job that never goes away refuses (exit 1), naming the settle bound', async (t) => {
  const f = fixture(t);
  const sentinel = legacySentinel(f);
  let clock = 0;
  // Every print reads loaded: the job never finishes exiting.
  const exec = darwinExec(sentinel, { linger: 1_000_000 });
  const result = await runMigrate(applyOptions(f, {
    platform: 'darwin', exec, portOpen: () => false, nowMs: () => clock, sleep: async (ms) => { clock += Math.max(ms, 5_000); },
  }));

  assert.equal(result.exitCode, 1, `expected a refusal: ${result.refusals.join('; ')}`);
  assert.match(result.refusals.join('\n'), new RegExp(`launchd job gui/${process.getuid()}/${LEGACY.serviceLabel} still loaded after 65000 ms`));
  assert.equal(result.quiesce, null, 'the down-check was never reached');
});

// A rollback that re-bootstraps the legacy job drops ONLY the sentinel this run created.
test('--rollback removes a sentinel the run created, and keeps a pre-existing one', async (t) => {
  // (a) the run created the sentinel: rollback drops it so the legacy job can come back up.
  const created = fixture(t);
  const createdSentinel = legacySentinel(created);
  const applied = await runMigrate(applyOptions(created, { platform: 'darwin', exec: darwinExec(createdSentinel) }));
  assert.equal(applied.exitCode, 0, applied.refusals.join('; '));
  assert.equal(fs.existsSync(createdSentinel), true);
  const rolled = await runMigrate({ ...applyOptions(created), verb: 'rollback', platform: 'darwin', exec: darwinExec(createdSentinel) });
  assert.equal(rolled.exitCode, 0, rolled.refusals.join('; '));
  assert.equal(fs.existsSync(createdSentinel), false, 'a sentinel the run created is dropped before the re-bootstrap');

  // (b) a pre-existing sentinel (an armed hold, or a stale uninstall) is not this run's to remove.
  const kept = fixture(t);
  const keptSentinel = legacySentinel(kept);
  fs.mkdirSync(path.dirname(keptSentinel), { recursive: true });
  fs.writeFileSync(keptSentinel, 'PRE');
  const applied2 = await runMigrate(applyOptions(kept, { platform: 'darwin', exec: darwinExec(keptSentinel) }));
  assert.equal(applied2.exitCode, 0, applied2.refusals.join('; '));
  assert.equal(applied2.quiesce.respawnHold.preexisting, true);
  const rolled2 = await runMigrate({ ...applyOptions(kept), verb: 'rollback', platform: 'darwin', exec: darwinExec(keptSentinel) });
  assert.equal(rolled2.exitCode, 0, rolled2.refusals.join('; '));
  assert.equal(fs.existsSync(keptSentinel), true, 'a pre-existing sentinel is kept');
  assert.equal(fs.readFileSync(keptSentinel, 'utf8'), 'PRE');
});
