'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { main } = require('../bin/create-memda');
const { fakeDeps, tmpDir, TEST_TAG, TEST_COMMIT } = require('./helpers');

// This tree ships an UNBAKED release identity, so every network command spells one out. An
// explicit identity is complete by construction -- `--ref` without `--commit` is a refusal.
const IDENTITY = ['--ref', TEST_TAG, '--commit', TEST_COMMIT];

function cli(t, extra = {}) {
  const base = tmpDir(t);
  const f = fakeDeps({ home: base, cwd: base, ...extra });
  return { base, ...f };
}

test('help and version exit 0; a bad flag exits 2', async (t) => {
  const c = cli(t);
  assert.equal(await main(['--help'], c.deps), 0);
  assert.match(c.calls.logs.join('\n'), /Node >= 24\.22\.0/);
  assert.equal(await main(['--version'], c.deps), 0);
  assert.equal(await main(['--bogus'], c.deps), 2);
});

test('the help text documents --memda-app, --build-memda-app and the rollback line', async (t) => {
  const c = cli(t);
  assert.equal(await main(['--help'], c.deps), 0);
  const help = c.calls.logs.join('\n');
  assert.match(help, /--memda-app \[<bundle path>\]/, 'the opt-in flag is named');
  assert.match(help, /--build-memda-app/, 'the build flag is named');
  // Exactly the rollback instruction the brief pins (the help text wraps it over two lines).
  assert.match(help, /To go back to\s+the script launcher, run the same `service` command without --memda-app\./);
});

test('install without a repo URL or --source fails with the release-identity refusal and creates nothing', async (t) => {
  const c = cli(t);
  const dir = path.join(c.base, 'inst');
  assert.equal(await main(['install', dir], c.deps), 1);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(c.calls.runLive.length, 0);
});

test('install -> status -> uninstall through the CLI, with every effect faked', async (t) => {
  const c = cli(t, { env: { MEMDA_REPO_URL: 'https://github.com/example/memda' } });
  const dir = path.join(c.base, 'inst');
  assert.equal(await main(['install', dir, '--port', '7556', ...IDENTITY], c.deps), 0);
  assert.equal(await main(['status', '--dir', dir], c.deps), 1, 'stopped is non-zero');
  assert.equal(await main(['uninstall', '--dir', dir, '--yes'], c.deps), 0);
  assert.equal(fs.existsSync(dir), false);
});

test('an unbaked CLI install with no identity, and an incomplete one, both exit 1 naming the flag', async (t) => {
  const c = cli(t, { env: { MEMDA_REPO_URL: 'https://github.com/example/memda' } });
  const dir = path.join(c.base, 'inst');
  const err = captureStderr(t);
  assert.equal(await main(['install', dir], c.deps), 1);
  assert.match(err.join(''), /carries no release identity/);
  err.length = 0;
  assert.equal(await main(['install', dir, '--ref', TEST_TAG], c.deps), 1);
  assert.match(err.join(''), /must be complete/);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(c.calls.runLive.length, 0);

  // --allow-scripts is an install/update flag and validates its <name>@<version> shape.
  assert.equal(await main(['status', '--dir', dir, '--allow-scripts', 'x@1'], c.deps), 2);
  assert.equal(await main(['install', dir, ...IDENTITY, '--allow-scripts', 'nope'], c.deps), 2);
  assert.equal(await main(['install', dir, ...IDENTITY, '--allow-scripts', 'plug@1.2.3'], c.deps), 0);
});

test('start on a directory that is not an install is an error', async (t) => {
  const c = cli(t);
  assert.equal(await main(['start', '--dir', path.join(c.base, 'nothing')], c.deps), 1);
  assert.equal(c.calls.spawn.length, 0);
});

// --- the marker's data dir is authoritative for every command except install ---

async function installWithCustomData(t) {
  const c = cli(t, { env: { MEMDA_REPO_URL: 'https://github.com/example/memda' } });
  const dir = path.join(c.base, 'inst');
  const custom = path.join(c.base, 'custom-data');
  assert.equal(await main(['install', dir, '--port', '7556', '--data-dir', custom, ...IDENTITY], c.deps), 0);
  return { c, dir, custom };
}

test('status/start/stop/doctor/update use the marker data dir without any flag', async (t) => {
  const { c, dir, custom } = await installWithCustomData(t);
  c.calls.logs.length = 0;
  assert.equal(await main(['status', '--dir', dir, '--json'], c.deps), 1);
  assert.equal(JSON.parse(c.calls.logs.join('\n')).dataDir, custom);
  let up = false;
  c.deps.httpGet = async () => (up ? 200 : 0);
  const spawnDetached = c.deps.spawnDetached;
  c.deps.spawnDetached = (...a) => { up = true; return spawnDetached(...a); };
  assert.equal(await main(['start', '--dir', dir, '--wait', '5'], c.deps), 0);
  assert.equal(c.calls.spawn[0].env.CTM_DATA_DIR, custom);
  assert.equal(c.calls.spawn[0].env.MEMDA_DATA_DIR, custom);
  assert.ok(fs.existsSync(custom));
  assert.equal(fs.existsSync(path.join(dir, 'data')), false, 'the default <root>/data was never created');
  await main(['stop', '--dir', dir], c.deps);
  c.calls.logs.length = 0;
  await main(['doctor', '--dir', dir], c.deps);
  assert.ok(!c.calls.logs.join('\n').includes(path.join(dir, 'data')));
  const L = require('../lib/layout');
  const layout = L.adoptMarkerDataDir(L.resolveLayout({ flags: { dir }, env: {}, home: c.base, cwd: c.base }));
  assert.equal(layout.dataDir, custom, 'update resolves the same layout');
});

function captureStderr(t) {
  const out = [];
  t.mock.method(process.stderr, 'write', (chunk) => { out.push(String(chunk)); return true; });
  return out;
}

test('an explicit data dir that differs from the marker is an error on every non-install command', async (t) => {
  const { c, dir, custom } = await installWithCustomData(t);
  const other = path.join(c.base, 'other-data');
  const err = captureStderr(t);
  for (const cmd of ['status', 'start', 'stop', 'doctor', 'update']) {
    err.length = 0;
    assert.equal(await main([cmd, '--dir', dir, '--data-dir', other], c.deps), 1, cmd);
    const msg = err.join('');
    assert.match(msg, /this install uses data dir/, cmd);
    assert.ok(msg.includes(custom) && msg.includes(other), `${cmd}: message names both directories`);
  }
  assert.equal(c.calls.spawn.length, 0);
  assert.equal(c.calls.runLive.filter((r) => r[0] === 'git' && r[1] !== 'clone').length, 0, 'update refused before running anything');
  c.calls.logs.length = 0;
  err.length = 0;
  assert.equal(await main(['status', '--dir', dir], { ...c.deps, env: { ...c.deps.env, MEMDA_INSTALL_DATA_DIR: other } }), 1);
  assert.match(err.join(''), /this install uses data dir/);
  assert.equal(c.calls.logs.join('').includes('stopped'), false, 'refused before reporting status');
  // the same directory restated explicitly is fine
  err.length = 0;
  assert.equal(await main(['status', '--dir', dir, '--data-dir', custom], c.deps), 1, 'stopped, but not a layout error');
  assert.equal(err.join(''), '');
});

test('adoptMarkerDataDir compares real paths: a symlinked alias of the recorded data dir is not a mismatch', async (t) => {
  const { c, dir, custom } = await installWithCustomData(t);
  fs.mkdirSync(custom, { recursive: true });
  const alias = path.join(c.base, 'alias-data');
  fs.symlinkSync(custom, alias);
  const L = require('../lib/layout');
  const layout = L.adoptMarkerDataDir(L.resolveLayout({ flags: { dir, dataDir: alias }, env: {}, home: c.base, cwd: c.base }));
  assert.equal(layout.dataDir, custom);
  const err = captureStderr(t);
  assert.equal(await main(['status', '--dir', dir, '--data-dir', alias], c.deps), 1, 'stopped, not a layout error');
  assert.equal(err.join(''), '');
});

// --- `migrate` forwards its flags to runMigrate ------------------------------------------------

// The CLI's migrate branch requires ../lib/migrate at call time, so the module is stubbed through the
// require cache: this asserts the OPTIONS the CLI hands over, without running a migrator (and without
// a fixture HOME). Everything used here is a neutral path; nothing is read or written.
async function captureMigrateOptions(t, argv) {
  const migratePath = require.resolve('../lib/migrate');
  const saved = require.cache[migratePath];
  const seen = [];
  require.cache[migratePath] = {
    id: migratePath,
    filename: migratePath,
    loaded: true,
    exports: { runMigrate: async (options) => { seen.push(options); return { ok: true, exitCode: 0 }; } },
  };
  t.after(() => {
    if (saved) require.cache[migratePath] = saved;
    else delete require.cache[migratePath];
  });
  const c = cli(t);
  const code = await main(argv, c.deps);
  return { code, seen };
}

test('migrate forwards --brain-source to runMigrate, next to --legacy-source and --host-map', async (t) => {
  const brain = path.join('/srv/fixture-home', '.memda', 'live-data', 'memda-brain.db');
  const { code, seen } = await captureMigrateOptions(t, [
    'migrate', '--from', path.join('/srv/fixture-home', '.memda'), '--home', '/srv/fixture-home',
    '--legacy-source', '/srv/fixture-home/memda-src',
    '--host-map', 'old.example.invalid=new.example.invalid',
    '--brain-source', brain,
  ]);

  assert.equal(code, 0, 'the CLI returns the migrator result exit code');
  assert.equal(seen.length, 1, 'runMigrate was called once');
  assert.equal(seen[0].brainSource, brain);
  // The neighbours are still forwarded, and the parsed forms (not the raw strings) are what arrive.
  assert.equal(seen[0].legacySource, '/srv/fixture-home/memda-src');
  assert.deepEqual(seen[0].hostMaps, [{ from: 'old.example.invalid', to: 'new.example.invalid' }]);
  assert.equal(seen[0].from, path.join('/srv/fixture-home', '.memda'));
  assert.equal(seen[0].home, '/srv/fixture-home');

  // Without the flag the option is a plain undefined, never a stub value.
  const bare = await captureMigrateOptions(t, ['migrate', '--from', path.join('/srv/fixture-home', '.memda'), '--home', '/srv/fixture-home']);
  assert.equal(bare.seen[0].brainSource, undefined);
});

test('migrate forwards --leave-unadopted-identity to runMigrate', async (t) => {
  const from = path.join('/srv/fixture-home', '.memda');
  const { code, seen } = await captureMigrateOptions(t, ['migrate', '--from', from, '--home', '/srv/fixture-home', '--leave-unadopted-identity']);
  assert.equal(code, 0, 'the CLI returns the migrator result exit code');
  assert.equal(seen[0].leaveUnadoptedIdentity, true);

  // Without the flag the migrator gets an explicit false, so its unadopted refusal stays in force.
  const bare = await captureMigrateOptions(t, ['migrate', '--from', from, '--home', '/srv/fixture-home']);
  assert.equal(bare.seen[0].leaveUnadoptedIdentity, false);
});

// --- `switch` forwards its flags to runSwitch ---------------------------------------------------

// The twin of captureMigrateOptions for ../lib/cutover/switch: assert the OPTIONS the CLI hands over,
// without running a cutover (the switch branch requires this module at call time, so the cache stub is
// seen). Every path here is neutral; nothing is read or written.
async function captureSwitchOptions(t, argv) {
  const switchPath = require.resolve('../lib/cutover/switch');
  const saved = require.cache[switchPath];
  const seen = [];
  require.cache[switchPath] = {
    id: switchPath,
    filename: switchPath,
    loaded: true,
    exports: { runSwitch: async (options) => { seen.push(options); return { ok: true, exitCode: 0 }; } },
  };
  t.after(() => {
    if (saved) require.cache[switchPath] = saved;
    else delete require.cache[switchPath];
  });
  const c = cli(t);
  const code = await main(argv, c.deps);
  return { code, seen };
}

test('switch forwards --brain-source to runSwitch, next to --stage and --from', async (t) => {
  const brain = path.join('/srv/fixture-home', '.memda', 'live-data', 'memda-brain.db');
  const { code, seen } = await captureSwitchOptions(t, [
    'switch', '--checkout', '/srv/fixture-home/new-co', '--legacy-source', '/srv/fixture-home/memda-src',
    '--home', '/srv/fixture-home', '--from', path.join('/srv/fixture-home', '.memda'),
    '--stage', '/srv/fixture-home/stage', '--brain-source', brain,
  ]);

  assert.equal(code, 0, 'the CLI returns the switch result exit code');
  assert.equal(seen.length, 1, 'runSwitch was called once');
  assert.equal(seen[0].brainSource, brain);
  // The neighbours are still forwarded, so the new field did not displace one.
  assert.equal(seen[0].stage, '/srv/fixture-home/stage');
  assert.equal(seen[0].from, path.join('/srv/fixture-home', '.memda'));
  assert.equal(seen[0].home, '/srv/fixture-home');

  // Without the flag the option is a plain undefined, never a stub value: the switch then defaults to
  // the brain its stage recorded, or the migrator's own resolution.
  const bare = await captureSwitchOptions(t, [
    'switch', '--checkout', '/srv/fixture-home/new-co', '--legacy-source', '/srv/fixture-home/memda-src',
    '--home', '/srv/fixture-home',
  ]);
  assert.equal(bare.seen[0].brainSource, undefined);
});

// The switch branch forwards BOTH new choices to runSwitch -- the URL host rewrites and the
// unadopted-identity acceptance -- so a CLI that stopped forwarding either would fail here.
test('switch forwards --host-map and --leave-unadopted-identity to runSwitch', async (t) => {
  const { code, seen } = await captureSwitchOptions(t, [
    'switch', '--checkout', '/srv/fixture-home/new-co', '--legacy-source', '/srv/fixture-home/memda-src',
    '--home', '/srv/fixture-home', '--from', path.join('/srv/fixture-home', '.memda'),
    '--host-map', 'old.example.invalid=new.example.invalid',
    '--host-map', 'ingest.example.invalid=telemetry.example.invalid',
    '--leave-unadopted-identity',
  ]);

  assert.equal(code, 0, 'the CLI returns the switch result exit code');
  assert.equal(seen.length, 1, 'runSwitch was called once');
  assert.deepEqual(seen[0].hostMaps, [
    { from: 'old.example.invalid', to: 'new.example.invalid' },
    { from: 'ingest.example.invalid', to: 'telemetry.example.invalid' },
  ]);
  assert.equal(seen[0].leaveUnadoptedIdentity, true);

  // Unnamed, both arrive as a plain undefined: the switch then forwards no host pair and leaves the
  // migrator's own unadopted refusal in force.
  const bare = await captureSwitchOptions(t, [
    'switch', '--checkout', '/srv/fixture-home/new-co', '--legacy-source', '/srv/fixture-home/memda-src',
    '--home', '/srv/fixture-home',
  ]);
  assert.equal(bare.seen[0].hostMaps, undefined);
  assert.equal(bare.seen[0].leaveUnadoptedIdentity, undefined);
});

// (bugs 1-3): the CLI hands runSwitch the process uid (never a literal 0), the
// operator's own --node-bin marked explicit, and the --verify-timeout-ms budget.
test('switch forwards uid, --node-bin (marked explicit) and --verify-timeout-ms to runSwitch', async (t) => {
  const nodeBin = path.join('/opt', 'pinned-node', 'node');
  const { code, seen } = await captureSwitchOptions(t, [
    'switch', '--checkout', '/srv/fixture-home/new-co', '--legacy-source', '/srv/fixture-home/memda-src',
    '--home', '/srv/fixture-home', '--node-bin', nodeBin, '--verify-timeout-ms', '900000',
  ]);
  assert.equal(code, 0);
  assert.equal(seen.length, 1);
  // The uid the CLI passes is this process's own (getuid is always defined off Windows).
  assert.equal(seen[0].uid, process.getuid());
  assert.ok(seen[0].uid !== 0 || process.getuid() === 0, 'never a silent 0 for a non-root caller');
  assert.equal(seen[0].nodeBin, nodeBin);
  assert.equal(seen[0].nodeBinExplicit, true, 'the operator\'s own path is the one preflight verifies');
  assert.equal(seen[0].verifyTimeoutMs, 900000);

  // Unnamed, both node knobs arrive as a plain undefined and the timeout is never a stub value.
  const bare = await captureSwitchOptions(t, [
    'switch', '--checkout', '/srv/fixture-home/new-co', '--legacy-source', '/srv/fixture-home/memda-src',
    '--home', '/srv/fixture-home',
  ]);
  assert.equal(bare.seen[0].nodeBin, undefined);
  assert.equal(bare.seen[0].nodeBinExplicit, false);
  assert.equal(bare.seen[0].verifyTimeoutMs, undefined);
});

// --- `migrate --check-receipt` -------------------------------------------------------

test('migrate --check-receipt reports whether a receipt is still valid for this code', async (t) => {
  const c = cli(t);
  const { migratorSourceHash } = require('../lib/migrate/receipt');
  // A receipt this code could have produced: same migrator hash, schema 1.
  const good = path.join(c.base, 'receipt.json');
  fs.writeFileSync(good, `${JSON.stringify({ schema: 1, at: '2026-01-01T00:00:00Z', migrator: { package: 'create-memda', version: '0.0.0', sha256: migratorSourceHash() }, go: true })}\n`);
  assert.equal(await main(['migrate', '--check-receipt', good], c.deps), 0);
  // The line names THIS migrator (the running code), not the receipt's own recorded version.
  assert.match(c.calls.logs.join('\n'), /receipt ok for create-memda \d+\.\d+\.\d+ \([0-9a-f]{12}\): .*go=true/);

  // --json returns the outcome as one line (no log lines were written for it).
  c.calls.logs.length = 0;
  assert.equal(await main(['migrate', '--check-receipt', good, '--json'], c.deps), 0);
  assert.equal(JSON.parse(c.calls.logs.join('\n')).ok, true);

  // A stale receipt: same schema, a migrator hash this code cannot have produced. Refused (exit 1),
  // with the reason going to stderr, and nothing written.
  const stale = path.join(c.base, 'stale.json');
  fs.writeFileSync(stale, `${JSON.stringify({ schema: 1, at: '2026-01-01T00:00:00Z', migrator: { sha256: 'a'.repeat(64) }, go: true })}\n`);
  const warn = [];
  const deps = { ...c.deps, warn: (line) => warn.push(String(line)) };
  assert.equal(await main(['migrate', '--check-receipt', stale], deps), 1);
  assert.match(warn.join('\n'), /REFUSED -- stale receipt/);
  // A file that is not there, and one that is not a receipt.
  assert.equal(await main(['migrate', '--check-receipt', path.join(c.base, 'nope.json')], deps), 1);
  assert.match(warn.join('\n'), /no receipt at/);
  assert.equal(await main(['migrate', '--check-receipt', path.join(c.base, 'stale.json'), '--rehearse'], deps), 2, 'a verb alongside it is a usage problem');
});
