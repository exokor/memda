'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('../tests/helpers/legacy-brand-fixture');

// The migrator's END-TO-END runs: the journaled, locked, resumable --apply/--rollback/--finalize/
// --status verbs, driven for real over a fake HOME. They live in the integration tier because each one runs
// two or more full migrator applies over a fixture; the unit-tier twin (tests/migrate-cli.test.js)
// keeps the read-only plan, the refusals, the CLI argument handling and the formatting, which run in
// well under a second each. The crash-at-every-boundary case alone is 7-18 s here (23 applies,
// depending on host load), which is what pushed the unit file against its 60 s budget.
//
// Every seam is faked: the integrations module, the service module and `exec`. Nothing here starts a
// service, runs launchctl/systemctl, contacts a port or touches a real home.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const Journal = require('../lib/migrate/journal');
const { CURRENT, LEGACY } = require('../lib/brand');
const { DEFAULT_PORT } = require('../lib/layout');
// The shared fixture helper lives in the unit-tier `tests/` directory (it is not a test file), so
// from this file's own directory the path is one level up, then back into `tests/`.
const { tmpDir, stoppedCheckout } = require('../tests/helpers');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
// The installer's own script directory: the export keeps a project's bin/ (only the repo root's is renamed).
const { projectBinDir } = require('@memda/shared/repo-root.js');
const BIN = path.join(projectBinDir(path.join(__dirname, '..')), 'create-memda.js');
const COLUMN_CLASSES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8'));

// A functional tag value that spells the brand (memories.source = 'memda-coding'). Built from
// LEGACY so it reads the same in tools and after the export renames this file's text.
const TAG = `${LEGACY.identityPrefix}coding`;

const INTEGER_COLUMNS = new Set(['importance', 'access_count', 'embed_failed_count', 'occurred_at_ms', 'extraction_attempts', 'generation']);
const qi = (name) => `"${String(name).replace(/"/g, '""')}"`;

// The fresh-schema shape of one manifest table: exactly the manifest's columns, and nothing else, so
// a column the manifest lacks is the only thing that can be unclassified.
function createTable(db, table, columns, { pk = null } = {}) {
  const defs = Object.keys(columns).map((column) => `${qi(column)} ${INTEGER_COLUMNS.has(column) ? 'INTEGER' : 'TEXT'}${column === pk ? ' PRIMARY KEY' : ''}`);
  db.exec(`CREATE TABLE ${qi(table)} (${defs.join(', ')})`);
}

function insertRow(db, table, row) {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${qi(table)} (${columns.map(qi).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...columns.map((c) => row[c]));
}

const write = (file, content, mode = 0o644) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
};

// A fake legacy install: <base>/alice/.memda (home entries + data/) and <base>/bob as the new HOME.
// (The unit-tier twin also grows this fixture an optional machines table, an extra column and an
// unclassified entry; none of the end-to-end cases that live here asks for those, so this copy is the
// default shape alone.)
function fixture(t) {
  const base = tmpDir(t, 'migrate-cli-');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'bob');
  const sourceRoot = path.join(fromHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  fs.mkdirSync(toHome, { recursive: true });

  // core.db: the real worker_sessions shape (packages/ctm/db.js:6190) built from the manifest.
  const corePath = path.join(dataDir, 'core.db');
  fs.mkdirSync(dataDir, { recursive: true });
  // The legacy .env states both default-changed settings explicitly, so a real --apply is a
  // reading, not an assumed default (which the pinned-defaults verify rule refuses). Brand-free names:
  // CTM_TELEMETRY=0 always wins, CTM_FEEDBACK_URL is read as is.
  fs.writeFileSync(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');
  const core = new DatabaseSync(corePath);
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
    launch_json: JSON.stringify({
      briefPath: `${sourceRoot}/data/brief.md`,
      originalBriefPath: `${sourceRoot}/data/brief.orig.md`,
      renderedBriefPath: `${sourceRoot}/data/brief.rendered.md`,
      cwd: `${sourceRoot}/work`,
      ownedPaths: [`${sourceRoot}/work/a.js`],
      mcpServerNames: [LEGACY.spellings[11], 'other'],
    }),
    runtime_json: JSON.stringify({ touched_paths: [`${sourceRoot}/work/b.js`], progress: [] }),
    generation: 1,
    hide_at: '',
  });
  core.close();

  // The brain DB: memories (the file name carries the brand, so the map renames it).
  const brainPath = path.join(dataDir, LEGACY.brainDbFile);
  const brain = new DatabaseSync(brainPath);
  createTable(brain, 'memories', COLUMN_CLASSES.dbs[CURRENT.brainDbFile].tables.memories, { pk: 'id' });
  insertRow(brain, 'memories', {
    id: 'm1',
    source: TAG,
    source_id: 'x',
    source_channel: '',
    memory_type: 'note',
    direction: '',
    participants: '',
    subject: '',
    content: 'a diary entry about the thing',
    content_raw: '',
    metadata: JSON.stringify({ cwd: `${sourceRoot}/work`, note: 'kept' }),
    importance: 1,
    timestamp: '2026-01-01T00:00:00Z',
    ingested_at: '2026-01-01T00:00:01Z',
    consolidated_at: '',
    archived_at: '',
    extraction_status: 'done',
    domain: '',
    topic: '',
    last_accessed: '',
    access_count: 0,
    dedup_group: '',
    trigger_hint: '',
    embed_failed_count: 0,
    occurred_at_ms: 1,
    extraction_attempts: 0,
  });
  brain.close();

  write(path.join(dataDir, LEGACY.brainIdentityFile), `${JSON.stringify({ instanceId: `${LEGACY.identityPrefix}box-ab12`, createdAt: '2026-01-01T00:00:00Z' })}\n`);
  write(path.join(dataDir, 'vapid.json'), '{ "publicKey": "PUB", "privateKey": "PRIV" }\n');
  write(path.join(dataDir, 'config.json'), `${JSON.stringify({ memdaToken: 'token', dataDir: `${sourceRoot}/data` })}\n`);
  write(path.join(dataDir, 'usage-journals', '2026.jsonl'), '{"t":1}\n');
  // A stale pid file the migrator skips. The pid must never be a live process: runningSourcePids checks
  // it with the real isAlive (these runs inject none), so a plausible pid (4242) made 25 tests refuse
  // "stop the legacy server first" whenever a real process happened to hold it. 2147483646 is above
  // every pid_max (Linux 2^22, macOS 99999), so kill(pid, 0) answers ESRCH.
  write(path.join(dataDir, 'memda.pid'), '2147483646\n');
  write(path.join(dataDir, 'logs', 'memda.log'), 'skip me\n');
  write(path.join(dataDir, 'agent-bundles', 'a.js'), 'rebuild me\n');

  write(path.join(sourceRoot, 'live-data', 'state.json'), '{ "ok": true }\n');
  write(path.join(sourceRoot, 'mcp-gateway.json'), `${JSON.stringify({ mcpServers: { [LEGACY.spellings[11]]: { command: 'node', cwd: `${sourceRoot}/bin` } } })}\n`);
  write(path.join(sourceRoot, 'logs', 'ctm.log'), 'skip me too\n');
  write(path.join(sourceRoot, 'notarized-node', 'node'), 'rebuild me too\n');

  return { base, fromHome, toHome, sourceRoot, dataDir, from: sourceRoot, home: toHome };
}

// Every path under root with its sha256 and mode: the proof that the source was not touched.
function treeState(root) {
  const out = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) {
        out.push(`${path.relative(root, full)}/ ${stat.mode & 0o777}`);
        walk(full);
      } else {
        out.push(`${path.relative(root, full)} ${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')} ${stat.mode & 0o777}`);
      }
    }
  };
  walk(root);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Part B: the verbs (--apply/--status/--rollback/--finalize), the journal, the lock, resume,
// rollback and finalize.
//
// Every seam is faked: the integrations module, the service module and `exec`. Nothing here starts a
// service, runs launchctl/systemctl, contacts a port or touches a real home.
// ---------------------------------------------------------------------------------------------

// The legacy service label the integrations worker adds to brand.js. Built out of LEGACY.spellings so this file
// carries no brand literal (the export renames the text of everything outside the keep blocks).
const LEGACY_LABEL = ['com', LEGACY.spellings[11], 'server'].join('.');
const SERVICE_BRAND = Object.freeze({
  legacy: Object.freeze({ ...LEGACY, serviceLabel: LEGACY_LABEL, serviceUnit: `${LEGACY_LABEL}.service` }),
  current: CURRENT,
});

// The integrations contract, faked: planning is pure, apply takes the PRE-APPLY BACKUPS only and
// writes no byte under HOME, finalize removes the legacy entries, rollback restores the backups.
function fakeIntegrations({ items = ['legacy-mcp-server', 'legacy-hooks'], refusals = [] } = {}) {
  const calls = { plan: 0, apply: 0, finalize: 0, rollback: 0 };
  return {
    calls,
    planIntegrations: ({ home }) => { calls.plan += 1; return { items: items.map((id) => ({ id, path: path.join(home, `.${id}.json`) })), refusals }; },
    applyIntegrations: (plan) => { calls.apply += 1; return { applied: [], backedUp: plan.items.map((item) => item.id) }; },
    finalizeIntegrations: (plan) => { calls.finalize += 1; return { removed: plan.items.map((item) => item.id) }; },
    rollbackIntegrations: () => { calls.rollback += 1; return { restored: [...items] }; },
  };
}

function fakeService() {
  const calls = { start: [], stop: 0 };
  return {
    calls,
    startService: async (deps, layout, marker, options) => {
      calls.start.push({ root: layout.root, port: marker.port, noWait: options.noWait });
      return { running: true, pid: 4242, port: marker.port };
    },
    stopService: async () => { calls.stop += 1; return { stopped: true, pid: 4242 }; },
  };
}

function fakeExec() {
  const calls = [];
  const exec = (file, args = [], options = {}) => {
    calls.push({ file, args: [...args], options });
    // The quiesce step's down-check asks the supervisor through this same seam, and
    // `launchctl print` exits 0 for a LOADED job: the fixture models a stopped job (not loaded on
    // darwin, `inactive` on linux), or every darwin --apply would read as "still running".
    if (file === 'launchctl' && args[0] === 'print') return { status: 1, stdout: '', stderr: '' };
    if (file === 'systemctl' && args.includes('is-active')) return { status: 0, stdout: 'inactive\n', stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  exec.calls = calls;
  return exec;
}

// A full apply with every system seam faked. `homedir` is the fixture's HOME: outside
// --sandbox an --apply may only run against the real HOME, and the fixture HOME is the injected stand-in.
// The platform every run in this file takes (`lib/migrate/index/parts/02-merge-step.js:341`:
// `options.platform || process.platform`). Pinned explicitly so the runs -- and the one assertion that
// reads a platform-dependent fact (the respawn hold) -- can never drift apart; an `extra` may still
// override it for a single run.
const RUN_PLATFORM = process.platform;

const applyOptions = (f, extra = {}) => ({
  from: f.from,
  home: f.home,
  verb: 'apply',
  platform: RUN_PLATFORM,
  homedir: f.home,
  brand: SERVICE_BRAND,
  integrations: fakeIntegrations(),
  service: fakeService(),
  exec: fakeExec(),
  log: () => {},
  ...stoppedCheckout(path.dirname(f.home)),
  ...extra,
});

const targetRootOf = (f) => path.join(f.toHome, CURRENT.homeDirName);
const dataDirOf = (f) => path.join(targetRootOf(f), 'data');

// ── the rollback verb against the REAL integrations module ───────────────────────────────────────
//
// Above fakes the integrations step, so it cannot see the orchestrator's call site: the fake's
// `rollbackIntegrations` ignores its arguments. These tests inject no `integrations`, so the migrator
// loads lib/migrate/integrations.js itself and the call site has to match that module's contract --
// `rollbackIntegrations({ home, targetRoot, exec, fs }) -> { restored }`, ONE options object, with no
// plan (the backup index under `<targetRoot>/migrate/backups/` is the only input; integrations.js:461).
// Regression: the call site passed the plan first, so `targetRoot` was undefined and every
// `--rollback` died in `backupsRoot` with `TypeError: The "path" argument must be of type string` --
// exit 3, even against an empty backup index, so this verb had never run end to end.

// The migrator's own module load, with every other seam still a recording fake.
const realIntegrationsOptions = (f, extra = {}) => ({
  from: f.from,
  home: f.home,
  homedir: f.home,
  sandbox: true,
  brand: SERVICE_BRAND,
  exec: fakeExec(),
  platform: 'darwin',
  log: () => {},
  ...extra,
});

// One legacy-owned client binding under the new HOME, in the shape `--home $HOME --from $HOME/<legacy>`
// produces: the entry's path points into `<home>/<legacy.homeDirName>`, which is what the integrations step's ownership
// rule reads (`legacyRoots`). The fixture's legacy install and its HOME leg are two different
// directories here only because in tools the brand pair is the identity, so the migrator's target is
// not inside the source; the rule itself is textual.
function seedLegacyBinding(f) {
  const file = path.join(f.toHome, '.claude.json');
  write(file, `${JSON.stringify({
    mcpServers: {
      [LEGACY.mcpServerName]: { command: '/opt/node/bin/node', args: [path.join(f.home, LEGACY.homeDirName, 'bin', 'mcp-stdio.js')] },
      'user-own': { command: 'node', args: ['/opt/other/thing.js'] },
    },
  }, null, 2)}\n`);
  return file;
}

test('a crash after EVERY step boundary resumes to done, with the same target bytes as one clean run', async (t) => {
  // Every boundary the STEP RUNNER produces. `set-aside` is deliberately not one of
  // them: its rename has to happen before the journal exists (the journal lives inside the target --
  // index.js works the ordering through), so there is no runner boundary to crash at, and this fixture's
  // target is empty besides. Its own resume behaviour (the record survives a kill after the set-aside
  // stage) is pinned in tests/migrate-set-aside.test.js.
  //
  // One fixture for the whole test, and one clean reference run shared by every boundary. The migrator
  // writes ONLY under the target, so a boundary needs nothing but a fresh target, and the
  // migrated data dir is a pure function of the fixture's own paths -- the same comparison the old
  // per-boundary clean run made, at a fraction of the file I/O. `withoutMarker` drops the one file the
  // migrator stamps with a wall-clock `at` (the clean-shutdown marker), which differs by construction.
  const f = fixture(t);
  const withoutMarker = (rows) => rows.filter((row) => !String(row).startsWith('clean-shutdown.marker '));

  fs.rmSync(targetRootOf(f), { recursive: true, force: true });
  const clean = await runMigrate(applyOptions(f));
  assert.equal(clean.exitCode, 0, clean.refusals.join('; '));
  assert.equal(clean.verify.ok, true);
  const cleanData = withoutMarker(treeState(dataDirOf(f)));

  for (const boundary of Journal.STEPS.filter((name) => name !== 'set-aside')) {
    fs.rmSync(targetRootOf(f), { recursive: true, force: true });
    const crashed = await runMigrate(applyOptions(f, {
      crash: (name) => { if (name === boundary) throw new Error(`injected crash after ${name}`); },
    }));
    assert.equal(crashed.exitCode, 3, `a crash after ${boundary} is an internal error`);

    const resumed = await runMigrate(applyOptions(f));
    assert.equal(resumed.exitCode, 0, `resume after ${boundary}: ${resumed.refusals.join('; ')}`);
    assert.equal(resumed.verify.ok, true, `verify after ${boundary}`);
    assert.equal(Journal.readJournal(targetRootOf(f)).steps.at(-1).name, 'done', `the resume after ${boundary} reached done`);
    // The clean-shutdown marker is written fresh by each run, so its `at` differs by construction:
    // assert it is there and says `migrate`, then compare everything else byte for byte.
    const marker = JSON.parse(fs.readFileSync(path.join(dataDirOf(f), 'clean-shutdown.marker'), 'utf8'));
    assert.equal(marker.reason, 'migrate', `the resume after ${boundary} left the migrator's marker`);

    // The resumed target has to be byte-identical to the uninterrupted run. The
    // comparison stays inside one fixture because the migrated bytes embed the fixture's own paths.
    assert.deepEqual(withoutMarker(treeState(dataDirOf(f))), cleanData, `the target data differs after a resume at ${boundary}`);
  }
});

test('a real SIGKILL mid-run (child process) resumes cleanly', async (t) => {
  const f = fixture(t);
  // The child runs the same migrator and kills itself after the verify step is journaled: a genuine
  // mid-sequence death, with no chance to clean up (the lock file is left behind on purpose).
  const script = `
    const { runMigrate } = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'migrate'))});
    const [from, home, boundary, legacyCheckout] = process.argv.slice(1);
    runMigrate({
      from, home, verb: 'apply', homedir: home, log: () => {},
      // The legacy checkout is already stopped: no process listed, none signalled, no port bound.
      legacyCheckout, checkoutCtx: { listProcesses: () => [], signal: () => { throw new Error('signalled'); }, isPortFree: async () => true },
      integrations: { planIntegrations: () => ({ items: [], refusals: [] }), applyIntegrations: () => ({ applied: [], backedUp: [] }) },
      service: { startService: async () => ({ running: true }) },
      // A stopped supervisor lets the child reach the intentional SIGKILL boundary.
      exec: (file, args = []) => (file === 'launchctl' && args[0] === 'print'
        ? { status: 1 }
        : (file === 'systemctl' && args.includes('is-active') ? { status: 0, stdout: 'inactive' } : { status: 0 })),
      crash: (name) => { if (name === boundary) process.kill(process.pid, 'SIGKILL'); },
    }).then((r) => process.exit(r.exitCode), () => process.exit(99));
  `;
  const child = spawnSync(process.execPath, ['-e', script, f.from, f.home, 'verify-dbs', stoppedCheckout(path.dirname(f.home)).legacyCheckout], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', `the child was killed (status ${child.status}): ${child.stderr}`);
  const journal = Journal.readJournal(targetRootOf(f));
  assert.equal(Journal.isStepDone(journal, 'verify-dbs'), true, 'the journal kept what the killed run had finished');
  assert.equal(Journal.isStepDone(journal, 'transform-files'), false);
  assert.equal(fs.existsSync(Journal.lockPath(targetRootOf(f))), true, 'a killed run leaves its lock behind');

  const resumed = await runMigrate(applyOptions(f));
  assert.equal(resumed.exitCode, 0, resumed.refusals.join('; '));
  assert.equal(resumed.lock.tookOver, true, 'the stale lock was taken over');
  assert.equal(resumed.verify.ok, true);
});

test('a step found started but not done cleans its own output and runs again', async (t) => {
  const f = fixture(t);
  await runMigrate(applyOptions(f));
  const targetRoot = targetRootOf(f);
  // Rewind the journal to "transform-dbs started" and dirty what that step had written.
  Journal.writeJournal(targetRoot, {
    schema: 1, from: f.sourceRoot, home: f.toHome, pathAliases: [], startedAt: 'rewound',
    steps: [{ name: 'snapshot', state: 'done', at: 'rewound', postcondition: 'x' }, { name: 'transform-dbs', state: 'started', at: 'rewound' }],
  });
  write(path.join(dataDirOf(f), 'half-written.bin'), 'from the killed attempt\n');

  const resumed = await runMigrate(applyOptions(f));
  assert.equal(resumed.exitCode, 0, resumed.refusals.join('; '));
  assert.equal(fs.existsSync(path.join(dataDirOf(f), 'half-written.bin')), false, 'the half-written output was cleaned');
  assert.equal(resumed.verify.ok, true);
});

test('a second apply is refused while the lock is held, and a stale lock is taken over (journaled)', async (t) => {
  const f = fixture(t);
  const targetRoot = targetRootOf(f);
  fs.mkdirSync(Journal.migrateDir(targetRoot), { recursive: true });
  fs.writeFileSync(Journal.lockPath(targetRoot), `${JSON.stringify({ pid: process.pid, at: 'held' })}\n`);

  const refused = await runMigrate(applyOptions(f, { isAlive: (pid) => pid === process.pid }));
  assert.equal(refused.exitCode, 1);
  assert.match(refused.refusals.join('\n'), /another migrate is running/);
  assert.equal(refused.lock.acquired, false);
  assert.equal(refused.lock.holder.pid, process.pid);

  // A lock whose holder is gone: replaced, and the takeover is recorded in the journal. A target that
  // holds only migrate/ (the lock) is not "non-empty content", so this reaches the lock check -- and
  // the journal records who holds the lock now plus the holder it displaced.
  fs.writeFileSync(Journal.lockPath(targetRoot), `${JSON.stringify({ pid: 999999, at: 'stale' })}\n`);
  const taken = await runMigrate(applyOptions(f, { isAlive: () => false }));
  assert.equal(taken.exitCode, 0, taken.refusals.join('; '));
  assert.equal(taken.lock.tookOver, true);
  const journal = Journal.readJournal(targetRoot);
  assert.deepEqual(journal.lock, { pid: process.pid, tookOver: true, holder: { pid: 999999, at: 'stale' } });
});

test('--rollback removes the migrated copy, restores integrations and re-bootstraps the legacy job', async (t) => {
  const f = fixture(t);
  const sourceBefore = treeState(f.sourceRoot);
  const integrations = fakeIntegrations();
  const service = fakeService();
  const exec = fakeExec();
  const targetRoot = targetRootOf(f);

  // The assertions below read the launchd shape (label + `bootout`), so the platform is pinned; on
  // Linux the same step names the systemd unit instead (legacyServiceCommands).
  const applied = await runMigrate(applyOptions(f, { integrations, service, exec, platform: 'darwin' }));
  assert.equal(applied.exitCode, 0, applied.refusals.join('; '));
  assert.deepEqual(applied.integrations.backedUp, ['legacy-mcp-server', 'legacy-hooks']);
  assert.deepEqual(applied.integrations.applied, [], 'applyIntegrations writes the current-brand entries on boot, not here');
  assert.equal(applied.service.legacy.label, LEGACY_LABEL);
  assert.equal(fs.existsSync(path.join(targetRoot, 'data')), true);
  const stopCall = exec.calls.find((call) => call.args.includes('bootout'));
  assert.equal(stopCall.args.some((arg) => String(arg).includes(LEGACY_LABEL)), true, `the legacy job was stopped by its exact label: ${JSON.stringify(stopCall)}`);

  const rolled = await runMigrate({ from: f.from, home: f.home, verb: 'rollback', homedir: f.home, brand: SERVICE_BRAND, integrations, service, exec, platform: 'darwin', log: () => {} });
  assert.equal(rolled.exitCode, 0, rolled.refusals.join('; '));
  assert.equal(fs.existsSync(path.join(targetRoot, 'data')), false, 'the migrated data dir is out of the target');
  const keptCopy = rolled.rollback.keptNew;
  assert.equal(path.dirname(keptCopy.to), path.join(`${targetRoot}-cutover`, 'rolled-back'), 'the copy is SET ASIDE under <targetRoot>-cutover/rolled-back/<stamp>/, never deleted');
  assert.equal(fs.existsSync(path.join(keptCopy.to, 'data', 'core.db')), true, 'the migrated core.db is kept, byte for byte');
  assert.deepEqual(rolled.rollback.removed, [], 'nothing is reported removed');
  assert.deepEqual(treeState(f.sourceRoot), sourceBefore, 'the source is untouched');
  assert.equal(integrations.calls.rollback, 1, 'rollbackIntegrations ran once');
  assert.equal(service.calls.stop, 1, 'the current install was stopped');
  const boot = exec.calls.filter((call) => call.args[0] === 'bootstrap');
  assert.equal(boot.length, 1);
  assert.equal(boot[0].args.some((arg) => String(arg).includes(LEGACY_LABEL)), true, JSON.stringify(boot[0]));
  assert.equal(Journal.readJournal(targetRoot).state, 'rolled-back');
  assert.equal(Journal.readJournal(targetRoot).steps.at(-1).name, 'done', 'the step record is kept for evidence');
});

// ── `--port`: the port the quiesce down-check probes ─────────────────────────────────────────────
//
// The migrator's quiesce step proves the legacy job is stopped by probing a port. Its default
// is the build's own DEFAULT_PORT, so without a passthrough an install that runs on another base port
// would be probed on 3456, read as "nothing answers" while it is in fact serving, and the whole
// down-check would prove nothing about it. The CLI's parsed `--port` is what
// carries the install's own port into the run, so this test drives the REAL CLI (no seam of its own
// beyond `--sandbox`, which is what keeps every system command out of the run) and reads the port the
// probe RECORDED. No socket is contacted: the migrator's port reading is its own default, "nothing
// answers", and this test only ever compares the recorded number.
test('`migrate --apply --port <n>` probes the port the caller named, not the default', (t) => {
  const chosen = 4199; // not the build default, and not a port this test ever contacts
  const env = (f) => ({ ...process.env, HOME: f.home });

  const withPort = fixture(t);
  const run = spawnSync(process.execPath, [BIN, 'migrate', '--from', withPort.from, '--home', withPort.home, '--apply', '--sandbox', '--port', String(chosen), '--json'], { env: env(withPort), encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const probed = JSON.parse(run.stdout).quiesce.probe;
  assert.equal(probed.port.port, chosen, 'the down-check probes the port the caller named');
  assert.notEqual(probed.port.port, DEFAULT_PORT, 'proving --port reached the run: the default is not used');
  assert.equal(probed.port.open, false, 'the reading is the migrator default; no socket is contacted');
  assert.equal(probed.down, true, 'a silent port, a gone pid and no supervisor read down');

  // The counterfactual, on a fixture of its own: with no --port the run probes the build default, so
  // the assertion above really is about the flag and not about the fixture.
  const withoutPort = fixture(t);
  const runDefault = spawnSync(process.execPath, [BIN, 'migrate', '--from', withoutPort.from, '--home', withoutPort.home, '--apply', '--sandbox', '--json'], { env: env(withoutPort), encoding: 'utf8' });
  assert.equal(runDefault.status, 0, runDefault.stderr || runDefault.stdout);
  assert.equal(JSON.parse(runDefault.stdout).quiesce.probe.port.port, DEFAULT_PORT, 'without --port the default is probed');
});

test('(real integrations): --rollback exits 0 and puts a backed-up binding back byte for byte', async (t) => {
  const f = fixture(t);
  const binding = seedLegacyBinding(f);
  const before = fs.readFileSync(binding);
  const targetRoot = targetRootOf(f);

  const applied = await runMigrate(realIntegrationsOptions(f, { verb: 'apply' }));
  assert.equal(applied.exitCode, 0, applied.refusals.join('; '));
  assert.deepEqual(applied.integrations.backedUp, ['mcp-claude-code-user'], 'the legacy binding was backed up');
  assert.deepEqual(applied.integrations.refusals, [], 'the real plan refused nothing');

  // The current install's own boot writer overwrites the binding (the integrations header names it); rollback
  // has to undo exactly that.
  write(binding, `${JSON.stringify({ mcpServers: { [CURRENT.mcpServerName]: { command: 'node', args: ['/opt/new/bin/mcp-stdio.js'] } } }, null, 2)}\n`);
  assert.notDeepEqual(fs.readFileSync(binding), before, 'the boot write changed the binding');

  const rolled = await runMigrate(realIntegrationsOptions(f, { verb: 'rollback' }));
  assert.equal(rolled.exitCode, 0, rolled.refusals.join('; '));
  assert.equal(rolled.ok, true);
  assert.deepEqual(rolled.integrations.rolledBack, { restored: ['mcp-claude-code-user'] });
  assert.deepEqual(fs.readFileSync(binding), before, 'the pre-apply bytes are back');
  // The migrated copy is SET ASIDE (never deleted) and only the journal dir is kept under the target.
  assert.equal(fs.existsSync(path.join(targetRoot, 'data')), false, 'the migrated data dir is out of the target');
  assert.equal(fs.existsSync(path.join(rolled.rollback.keptNew.to, 'data', 'core.db')), true, 'the migrated copy is kept');
  assert.deepEqual(fs.readdirSync(targetRoot), ['migrate'], 'only the journal dir is left under the target');
  assert.equal(Journal.readJournal(targetRoot).state, 'rolled-back');
});

test('(real integrations): --rollback with an empty backup index still exits 0', async (t) => {
  const f = fixture(t);
  const targetRoot = targetRootOf(f);

  const applied = await runMigrate(realIntegrationsOptions(f, { verb: 'apply' }));
  assert.equal(applied.exitCode, 0, applied.refusals.join('; '));
  assert.deepEqual(applied.integrations.backedUp, [], 'a bare HOME has no legacy binding to back up');
  assert.equal(fs.existsSync(path.join(targetRoot, 'migrate', 'backups', 'index.json')), false, 'no index was written at all');

  const rolled = await runMigrate(realIntegrationsOptions(f, { verb: 'rollback' }));
  assert.equal(rolled.exitCode, 0, rolled.refusals.join('; '));
  assert.deepEqual(rolled.integrations.rolledBack, { restored: [] });
  assert.equal(Journal.readJournal(targetRoot).state, 'rolled-back');
});

test('(CLI): `migrate --home <h> --rollback --sandbox --json` exits 0 after a sandbox apply', (t) => {
  const f = fixture(t);
  const binding = seedLegacyBinding(f);
  const before = fs.readFileSync(binding);
  const env = { ...process.env, HOME: f.home };

  const applied = spawnSync(process.execPath, [BIN, 'migrate', '--from', f.from, '--home', f.home, '--apply', '--sandbox', '--json'], { env, encoding: 'utf8' });
  assert.equal(applied.status, 0, applied.stderr || applied.stdout);
  assert.deepEqual(JSON.parse(applied.stdout).integrations.backedUp, ['mcp-claude-code-user']);

  write(binding, `${JSON.stringify({ mcpServers: { [CURRENT.mcpServerName]: { command: 'node', args: ['/opt/new/bin/mcp-stdio.js'] } } }, null, 2)}\n`);

  const rolled = spawnSync(process.execPath, [BIN, 'migrate', '--home', f.home, '--rollback', '--sandbox', '--json'], { env, encoding: 'utf8' });
  assert.equal(rolled.status, 0, rolled.stderr || rolled.stdout); // exit 3 (internal error) before the fix
  const payload = JSON.parse(rolled.stdout);
  assert.equal(payload.exitCode, 0);
  assert.deepEqual(payload.refusals, []);
  assert.deepEqual(payload.integrations.rolledBack, { restored: ['mcp-claude-code-user'] });
  assert.deepEqual(fs.readFileSync(binding), before, 'the CLI run restored the binding too');
  assert.equal(Journal.readJournal(targetRootOf(f)).state, 'rolled-back');
});

test('--finalize requires done, calls finalizeIntegrations, and deletes no file', async (t) => {
  const f = fixture(t);
  const integrations = fakeIntegrations();
  const sourceBefore = treeState(f.sourceRoot);
  const targetRoot = targetRootOf(f);

  const notYet = await runMigrate({ from: f.from, home: f.home, verb: 'finalize', homedir: f.home, brand: SERVICE_BRAND, integrations, log: () => {} });
  assert.equal(notYet.exitCode, 1);
  assert.match(notYet.refusals.join('\n'), /no migrate journal/);

  const applied = await runMigrate(applyOptions(f, { integrations }));
  assert.equal(applied.exitCode, 0, applied.refusals.join('; '));
  const dataBefore = treeState(path.join(targetRoot, 'data'));
  const rootBefore = treeState(targetRoot).filter((line) => !line.startsWith('migrate/'));

  const finalized = await runMigrate({ from: f.from, home: f.home, verb: 'finalize', homedir: f.home, brand: SERVICE_BRAND, integrations, log: () => {} });
  assert.equal(finalized.exitCode, 0, finalized.refusals.join('; '));
  assert.equal(finalized.finalize.removed, 2);
  assert.equal(integrations.calls.finalize, 1);
  assert.equal(Journal.readJournal(targetRoot).state, 'finalized');
  assert.deepEqual(treeState(path.join(targetRoot, 'data')), dataBefore, 'finalize deletes nothing under the target data dir');
  assert.deepEqual(treeState(targetRoot).filter((line) => !line.startsWith('migrate/')), rootBefore, 'nor anywhere else under the target root');
  assert.deepEqual(treeState(f.sourceRoot), sourceBefore, 'nor under the source');
});

test('a running source pid refuses without --sandbox, and the check is skipped with it', async (t) => {
  const f = fixture(t);
  // This test's own pid is alive by definition; the fixture already carries a memda.pid too.
  write(path.join(f.dataDir, 'ctm.pid'), `${process.pid}\n`);

  const refused = await runMigrate(applyOptions(f));
  assert.equal(refused.exitCode, 1);
  assert.match(refused.refusals.join('\n'), /stop the legacy server first/);
  assert.equal(refused.partial, false, 'nothing was written');
  assert.equal(fs.existsSync(targetRootOf(f)), false);

  const sandboxed = await runMigrate(applyOptions(f, { sandbox: true }));
  assert.equal(sandboxed.exitCode, 0, sandboxed.refusals.join('; '));
});

test('the service step (8) starts the install once the target has a checkout, and records the skip before that', async (t) => {
  const f = fixture(t);
  const service = fakeService();
  const targetRoot = targetRootOf(f);

  const first = await runMigrate(applyOptions(f, { service }));
  assert.equal(first.exitCode, 0, first.refusals.join('; '));
  assert.equal(typeof first.service.started.skipped, 'string', 'nothing to start: the target has no checkout yet');
  assert.equal(service.calls.start.length, 0);

  // Rewind the journal to just before the service step, then give the target a checkout: the resumed
  // run starts the install (and redoes nothing else -- every earlier step is already `done`).
  const journal = Journal.readJournal(targetRoot);
  Journal.writeJournal(targetRoot, { ...journal, steps: journal.steps.filter((step) => step.name !== 'service' && step.name !== 'done') });
  fs.mkdirSync(path.join(targetRoot, 'source', 'node_modules'), { recursive: true });
  const resumed = await runMigrate(applyOptions(f, { service }));
  assert.equal(resumed.exitCode, 0, resumed.refusals.join('; '));
  assert.equal(service.calls.start.length, 1);
  assert.deepEqual(service.calls.start[0], { root: targetRoot, port: 3456, noWait: true });
});

test('--status prints the journal and exits 0; a target with no journal exits 1', async (t) => {
  const f = fixture(t);
  const none = await runMigrate({ home: f.home, verb: 'status', log: () => {} });
  assert.equal(none.exitCode, 1);
  assert.match(none.refusals.join('\n'), /no migrate journal/);
  assert.equal(none.journal, null);

  await runMigrate(applyOptions(f));
  const logs = [];
  const status = await runMigrate({ home: f.home, verb: 'status', log: (line) => logs.push(line) });
  assert.equal(status.exitCode, 0);
  assert.equal(status.ok, true);
  assert.equal(status.journal.steps.at(-1).name, 'done');
  assert.match(logs.join('\n'), /journal/);
});

test('the integrations step takes the pre-apply backups and writes no byte under HOME', async (t) => {
  const f = fixture(t);
  const integrations = fakeIntegrations();
  const before = treeState(f.toHome);
  const result = await runMigrate(applyOptions(f, { integrations }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.deepEqual(result.integrations.backedUp, ['legacy-mcp-server', 'legacy-hooks']);
  assert.deepEqual(result.integrations.applied, []);
  // The ONLY thing under HOME is the target root this run wrote (plus the journal beside the data), and
  // the respawn hold it took on the legacy job before stopping it: the sentinel the legacy
  // CTM's own self-recovery helper honours has to outlive the switch, so it -- and the directories the
  // hold had to create -- is read out of the run's own report, never a hard-coded name, and exempted.
  const hold = result.quiesce && result.quiesce.respawnHold;
  const exempt = new Set();
  if (hold && hold.path) {
    assert.equal(fs.existsSync(hold.path), true, 'the hold stays after a successful apply');
    const holdRel = path.relative(f.toHome, hold.path).split(path.sep).join('/');
    exempt.add(holdRel);
    for (let rel = path.posix.dirname(holdRel); rel !== '.' && rel !== '/'; rel = path.posix.dirname(rel)) exempt.add(`${rel}/`);
  } else {
    // The hold is darwin-only (launchd is the only platform with this job control), so a run that
    // took none can only be a non-darwin one (public CI runs this suite on ubuntu-24.04).
    assert.notEqual(RUN_PLATFORM, 'darwin', 'a darwin run reports the respawn hold it took');
  }
  const outside = treeState(f.toHome).filter((line) => !line.startsWith(`${CURRENT.homeDirName}/`) && !exempt.has(line.split(' ')[0]));
  assert.deepEqual(outside, before, 'nothing outside the target root was touched');
});

test('a run with no verb copies data only: it never execs, never calls the service and never says apply', async (t) => {
  const f = fixture(t);
  const integrations = fakeIntegrations();
  const service = fakeService();
  const exec = fakeExec();
  // Deliberately NOT --sandbox: the data-only path must be inert on its own, not because a flag
  // disarmed it. The injected brand pair carries serviceLabel, so a wrong wiring would exec.
  const result = await runMigrate({ from: f.from, home: f.home, brand: SERVICE_BRAND, integrations, service, exec, log: () => {} });

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(result.verb, 'data', 'no verb is never spelled apply');
  assert.notEqual(result.verb, 'apply');
  assert.deepEqual(exec.calls, [], 'a data-only run ran no system command');
  assert.equal(service.calls.start.length, 0, 'the service was never started');
  assert.equal(integrations.calls.plan, 0, 'the integrations module was never called');
  assert.equal(integrations.calls.apply, 0);
  assert.equal(result.integrations.skipped, 'data-only run (no --apply)');
  assert.equal(result.service.started.skipped, 'data-only run (no --apply)');
  const journal = Journal.readJournal(targetRootOf(f));
  assert.equal(Journal.stepState(journal, 'integrations'), 'skipped');
  assert.equal(Journal.stepState(journal, 'service'), 'skipped');
  assert.equal(Journal.isStepDone(journal, 'integrations'), false, 'skipped is not done: a later --apply runs it');
  assert.equal(Journal.isStepDone(journal, 'service'), false);
  assert.equal(Journal.isStepDone(journal, 'done'), true, 'the data copy itself finished');
  // The data is really there: this is the same copy the old no-verb command made.
  assert.equal(fs.existsSync(path.join(dataDirOf(f), 'core.db')), true);

  // And a later --apply on the same target resumes into exactly the steps the data-only run skipped.
  const applied = await runMigrate(applyOptions(f, { integrations, service, exec }));
  assert.equal(applied.exitCode, 0, applied.refusals.join('; '));
  // An --apply plans the client bindings ONCE, at the plan stage (the identity report
  // the refusal rule reads), and the integrations step applies that same plan instead of re-planning.
  assert.equal(integrations.calls.plan, 1, 'one plan for the whole --apply');
  assert.equal(integrations.calls.apply, 1, 'the resume ran the integrations step');
  assert.equal(Journal.isStepDone(Journal.readJournal(targetRootOf(f)), 'service'), true);
});

test('--apply/--rollback/--finalize outside --sandbox require --home to be the real HOME', async (t) => {
  const f = fixture(t);
  const elsewhere = path.join(f.base, 'not-home');
  for (const verb of ['apply', 'rollback', 'finalize']) {
    const result = await runMigrate({ from: f.from, home: f.home, verb, homedir: elsewhere, brand: SERVICE_BRAND, exec: fakeExec(), integrations: fakeIntegrations(), service: fakeService(), log: () => {} });
    assert.equal(result.exitCode, 2, `${verb}: ${result.refusals.join('; ')}`);
    assert.equal(result.ok, false);
    assert.match(result.refusals.join('\n'), /--home must be your HOME/, verb);
    assert.match(result.refusals.join('\n'), /--sandbox to rehearse/, verb);
    assert.equal(fs.existsSync(targetRootOf(f)), false, `${verb} wrote nothing`);
  }
  // --status is free: it only reads.
  assert.equal((await runMigrate({ home: f.home, verb: 'status', homedir: elsewhere, log: () => {} })).exitCode, 1, 'no journal: exit 1, not 2');
  // The same apply under --sandbox is the rehearsal path.
  const sandboxed = await runMigrate(applyOptions(f, { sandbox: true }));
  assert.equal(sandboxed.exitCode, 0, sandboxed.refusals.join('; '));
  assert.equal(fs.existsSync(path.join(dataDirOf(f), 'core.db')), true);
});
