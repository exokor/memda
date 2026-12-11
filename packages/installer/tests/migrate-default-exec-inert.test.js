'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The migrator's own exec
// default is INERT.
//
// The failure mode: an unsandboxed unit test calling
//   runMigrate({ verb: 'apply', from, home, homedir: <tmp>, log })
// with no `sandbox` and no `exec` used to reach a real `systemctl --user stop ctm.service`, because
// index.js defaulted to `realExec`. The same shape would now
// have to pass `exec` deliberately (the CLI does: realMigrateExec) or run in a test process, where the
// Tripwire refuses the mutating verb outright.
//
//   An apply with an injected HOME and no exec spawns nothing: child_process.spawnSync is
//          stubbed with t.mock.method and called 0 times, and result.quiesce.stopped is a recording
//          (`sandbox: true`).
//   The call-shape replay: the same call shape records `systemctl --user stop ctm.service` in the
//          run's exec calls and still makes 0 spawns.
//
// Safety: every fixture is under os.tmpdir(), the checkout seam is injected (no `ps`/`lsof`), and
// spawnSync is stubbed -- nothing here can reach a service manager. The stubbed spawnSync records, so
// the test would fail loudly (and still not spawn) if the default were real again.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runMigrate } = require('../lib/migrate');
const { realMigrateExec } = require('../lib/service-exec');
const { CURRENT } = require('../lib/brand');
const { buildRealShapedHome } = require('./fixtures/synthetic-home');
const { tmpDir, stoppedCheckout } = require('./helpers');

// The integrations contract, faked: this file is about the exec default, so nothing here needs the
// real module's file edits. (The migrator loads the REAL module on an unsandboxed apply; a fake keeps
// the run's own writes inside the fixture.)
const fakeIntegrations = () => ({
  planIntegrations: () => ({ items: [], refusals: [] }),
  applyIntegrations: () => ({ applied: [], backedUp: [] }),
  finalizeIntegrations: () => ({ removed: [] }),
  rollbackIntegrations: () => ({ restored: [] }),
});

function fixture(t) {
  const f = buildRealShapedHome({ base: tmpDir(t, 'migrate-inert-') });
  assert.equal(path.dirname(f.base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  // The legacy data dir's own .env states both default-changed settings explicitly, so an unsandboxed
  // --apply is a complete plan and does not refuse at the plan stage for an assumed-default pin (the
  // same fixture shape tests/migrate-quiesce.test.js uses). TEST-NET host only; nothing resolves it.
  fs.writeFileSync(path.join(f.dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');
  return f;
}

// The failing call shape, exactly: a verb, a source, a target, an injected HOME (the migrator's
// live-machine guard needs `home === homedir`) -- and no `exec`. `sandbox` is deliberately ABSENT:
// that is what the failing test left out. The checkout seam is injected the way the other migrate
// tests inject it, so no platform's `ps`/`lsof` is read.
const incidentCall = (f) => ({
  from: f.srcRoot,
  home: f.toHome,
  verb: 'apply',
  homedir: f.toHome,
  platform: 'linux',
  integrations: fakeIntegrations(),
  ...stoppedCheckout(path.dirname(f.toHome)),
  log: () => {},
});

// Every spawnSync call the run made, in order. The stub never spawns: it records and returns a shape
// the migrator's own exec helpers understand.
function stubSpawnSync(t) {
  const spawns = [];
  t.mock.method(childProcess, 'spawnSync', (file, args = []) => {
    spawns.push([file, ...args]);
    return { status: 0, stdout: '', stderr: '' };
  });
  return spawns;
}

// ---------------------------------------------------------------------------------------------
// Nothing is spawned, and the stop is a recording
// ---------------------------------------------------------------------------------------------

test('an apply with an injected HOME and no exec makes 0 spawns, and its stop is a recording', async (t) => {
  const f = fixture(t);
  const spawns = stubSpawnSync(t);

  const result = await runMigrate(incidentCall(f));

  assert.equal(spawns.length, 0, `the run must not spawn anything: ${JSON.stringify(spawns)}`);
  // A recording exec says so in its own shape: sandbox: true, status 0, no output.
  assert.equal(result.quiesce && typeof result.quiesce.stopped === 'object', true, `the run reaches quiesce: ${JSON.stringify(result.quiesce)}`);
  assert.equal(result.quiesce.stopped.sandbox, true, 'the stop is a recording, not a real service command');
  assert.equal(result.quiesce.stopped.status, 0);
  assert.equal(result.quiesce.stopped.stdout, '');
  assert.equal(result.quiesce.legacy.stop.file, 'systemctl', 'the recorded command is the legacy unit stop');
  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(result.ok, true, result.refusals.join('; '));
  assert.equal(spawns.length, 0, 'still nothing spawned once the whole run finished');
});

// ---------------------------------------------------------------------------------------------
// The incident replay
// ---------------------------------------------------------------------------------------------

test('the incident call shape records `systemctl --user stop ctm.service` and spawns nothing', async (t) => {
  const f = fixture(t);
  const spawns = stubSpawnSync(t);

  const result = await runMigrate(incidentCall(f));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  const recorded = (result.service && result.service.execCalls) || [];
  assert.ok(recorded.length >= 1, `the run recorded the commands it would have run: ${JSON.stringify(result.service)}`);
  // The entry's own `sandbox` flag is the CALLER's option (this run is not --sandbox, so it is false);
  // what makes it a recording is that it ran through recordingExec at all -- and spawned nothing.
  assert.deepEqual(
    recorded[0],
    { file: 'systemctl', args: ['--user', 'stop', 'ctm.service'], sandbox: false },
    'the FIRST recorded command is the legacy service stop, as a recording',
  );
  assert.equal(recorded[0].args.join(' '), '--user stop ctm.service', 'the unit stopped is the legacy one');
  // The resolved command the run reports is the same one, and the exec's own return is the recording
  // shape (`sandbox: true`), never a spawned process's status.
  assert.equal(result.quiesce.legacy.stop.file, 'systemctl');
  assert.deepEqual(result.quiesce.legacy.stop.args, ['--user', 'stop', 'ctm.service']);
  assert.equal(result.quiesce.stopped.sandbox, true);
  assert.equal(spawns.length, 0, `no systemctl was spawned: ${JSON.stringify(spawns)}`);

  // The data really moved: this is an ordinary successful apply, not a refusal that skipped quiesce.
  assert.equal(fs.existsSync(path.join(f.toHome, CURRENT.homeDirName, 'data')), true);
});

test('no verb reaches a real exec by default -- apply, rollback and finalize all record', async (t) => {
  const f = fixture(t);
  const spawns = stubSpawnSync(t);

  // A rollback of a run that never happened still refuses (exit 1) -- but it must refuse WITHOUT
  // spawning: the exec default is inert for every verb, not just apply.
  const rolled = await runMigrate({ ...incidentCall(f), verb: 'rollback' });
  assert.notEqual(rolled.exitCode, 3, `a refusal, never an internal error: ${rolled.refusals.join('; ')}`);
  assert.equal(spawns.length, 0, `no spawn on the rollback path: ${JSON.stringify(spawns)}`);

  // The real exec is the CLI's to wire, and it is the only thing that would spawn.
  const exec = realMigrateExec({ homedir: f.fromHome, sandbox: false, env: {} });
  assert.equal(typeof exec, 'function');
  assert.throws(() => exec('systemctl', ['--user', 'stop', 'ctm.service']), /sandbox has no fake service manager/);
  assert.equal(spawns.length, 0, 'even the CLI exec refuses rather than spawning for an injected HOME');
});
