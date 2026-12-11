'use strict';

// Worker-private tmpdir: the slot broker's `status`/`reap` CLI resolved its
// broker directory from the bare `os.tmpdir()` alone, while every broker PRODUCER
// resolves it from `CTM_TEST_HOST_TMPDIR || os.tmpdir()`
// (tools/test-broker-context.js#defaultBrokerDir, and HostSlotBroker's own `dir`
// default in tools/test-slot-broker/init/02.js). A worker running with a PRIVATE
// TMPDIR and CTM_TEST_HOST_TMPDIR pointing at the real host temp dir therefore
// read a different -- and empty -- broker than the one its siblings were writing
// to: `status` reported no holders and `reap` reclaimed nothing.
//
// Each case below spawns the REAL CLI as a child with TMPDIR=<A> and
// CTM_TEST_HOST_TMPDIR=<B> (two private mkdtemp roots, removed in the test's own
// `t.after`), seeds a RECOGNISABLE broker state under each candidate directory
// (<A>/ctm-memda-test-slots and <B>/ctm-memda-test-slots), and asserts which one
// the child actually read. The real host broker directory is never touched: both
// roots are private to this file, and the child is given no positional broker dir
// and no CTM_TEST_BROKER_DIR, so the env resolution under test is the only thing
// that can decide.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { encodeBrokerRecord, pidScope } = require('../tools/test-broker-context.js');
const { binScript } = require('../packages/shared/repo-root');

const REPO_ROOT = path.resolve(__dirname, '..');
// The CLI under test, resolved through the layout-agnostic bin-dir helper (this file
// must not spell the repository layout in a literal; see tools/layout-literal-lint.js).
const CLI = binScript('test-slot-broker.js', __dirname);
const BROKER_DIR_NAME = 'ctm-memda-test-slots';

function makeTmpDir(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `broker-status-host-dir-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// One numbered slot of a broker directory, stamped in the producer's own on-disk
// envelope (the format tools/test-slot-broker/init/02.js writes), so the CLI reads it
// through the real decoder rather than as JSON of its own shape.
function seedSlot(brokerRoot, slot, record) {
  const slotDir = path.join(brokerRoot, BROKER_DIR_NAME, String(slot));
  fs.mkdirSync(slotDir, { recursive: true });
  fs.writeFileSync(path.join(slotDir, 'owner.json'), JSON.stringify(encodeBrokerRecord(record, 'owner')));
  return slotDir;
}

function ownerRecord({ pid, phase }) {
  return {
    pid,
    ppid: process.pid,
    worktree: REPO_ROOT,
    phase,
    since: new Date(Date.now() - 60_000).toISOString(),
    pidScope: pidScope(),
    resource: { cpuSlots: 1, memoryBytes: 512 * 1024 ** 2 },
    resourceVersion: 2,
    delegationVersion: 2,
    requestId: `fixture-ctx-${phase}`,
    tenantId: 'fixture-ctx',
    runId: 'fixture-ctx',
  };
}

// A pid that has already exited: no live process is attributable to it, so a slot
// stamped with it classifies REAPABLE (`owner-dead`) on any host.
function exitedPid() {
  const child = spawnSync(process.execPath, ['-e', '']);
  assert.equal(child.status, 0, `fixture child failed: ${child.stderr}`);
  assert.ok(Number.isInteger(child.pid) && child.pid > 0, 'fixture child has no pid');
  return child.pid;
}

// A child that inherits an enclosing gate's broker CONTEXT/protocol for a DIFFERENT
// dir refuses to start (tools/test-broker-context.js#resolveBrokerContext), and an
// inherited CTM_TEST_BROKER_DIR would override the very resolution under test -- so
// every spawn starts from process.env with those identity vars stripped, exactly as
// tests/admission-exit-code.test.js does.
function childEnv({ tmpdir, hostTmpdir }) {
  const env = { ...process.env };
  delete env.CTM_TEST_BROKER_CONTEXT;
  delete env.CTM_TEST_BROKER_DIR;
  delete env.CTM_TEST_BROKER_PROTOCOL_VERSION;
  delete env.CTM_TEST_SLOT_RESERVATION;
  env.TMPDIR = tmpdir;
  if (hostTmpdir === undefined) delete env.CTM_TEST_HOST_TMPDIR;
  else env.CTM_TEST_HOST_TMPDIR = hostTmpdir;
  return env;
}

function runCli(command, { env, args = [] }) {
  return spawnSync(process.execPath, [CLI, command, ...args], { encoding: 'utf8', cwd: REPO_ROOT, env });
}

test('`status` reads <CTM_TEST_HOST_TMPDIR>/ctm-memda-test-slots, never <TMPDIR>/...', (t) => {
  const privateTmp = makeTmpDir(t, 'private');
  const hostTmp = makeTmpDir(t, 'host');
 // Two DIFFERENT, mutually recognisable broker states: the private root holds slot 1,
 // the host root holds slot 7. The live pid is this test process's own, so the row
 // reads as a live holder under the CLI's real observer.
  seedSlot(privateTmp, 1, ownerRecord({ pid: process.pid, phase: 'private-root' }));
  seedSlot(hostTmp, 7, ownerRecord({ pid: process.pid, phase: 'host-root' }));
  assert.notEqual(path.resolve(privateTmp), path.resolve(hostTmp), 'fixture roots must be distinct');

  const result = runCli('status', { env: childEnv({ tmpdir: privateTmp, hostTmpdir: hostTmp }), args: ['--json'] });
  assert.equal(result.status, 0, `status exited ${result.status}: ${result.stdout}${result.stderr}`);
  const data = JSON.parse(result.stdout);
  assert.deepEqual(data.holders.map((holder) => holder.slot), [7], 'status must read the CTM_TEST_HOST_TMPDIR broker');
  assert.deepEqual(data.holders.map((holder) => holder.phase), ['host-root']);
  assert.equal(data.holders[0].pid, process.pid);
  assert.equal(data.reserved.cpuSlots, 1);

 // The discriminator: pointed the other way (CTM_TEST_HOST_TMPDIR=the private root),
 // the SAME CLI reads the other fixture -- so the assertion above is a real choice
 // between two different directories, not an artefact of an empty broker dir.
  const control = runCli('status', { env: childEnv({ tmpdir: privateTmp, hostTmpdir: privateTmp }), args: ['--json'] });
  assert.equal(control.status, 0, `control status exited ${control.status}: ${control.stdout}${control.stderr}`);
  assert.deepEqual(JSON.parse(control.stdout).holders.map((holder) => holder.slot), [1]);

 // ...and with NO CTM_TEST_HOST_TMPDIR at all (nothing re-imposed the host temp dir),
 // the pre-existing default is unchanged: the run's own TMPDIR is the answer.
  const unset = runCli('status', { env: childEnv({ tmpdir: privateTmp }), args: ['--json'] });
  assert.equal(unset.status, 0, `unset-host-tmpdir status exited ${unset.status}: ${unset.stdout}${unset.stderr}`);
  assert.deepEqual(JSON.parse(unset.stdout).holders.map((holder) => holder.slot), [1]);
});

test('`reap` reads the same dir -- it reclaims <CTM_TEST_HOST_TMPDIR>\'s dead holder and leaves <TMPDIR>\'s broker intact', (t) => {
  const privateTmp = makeTmpDir(t, 'private');
  const hostTmp = makeTmpDir(t, 'host');
  const deadPid = exitedPid();
  const hostSlotDir = seedSlot(hostTmp, 3, ownerRecord({ pid: deadPid, phase: 'host-dead' }));
  const privateSlotDir = seedSlot(privateTmp, 5, ownerRecord({ pid: deadPid, phase: 'private-dead' }));

  const result = runCli('reap', { env: childEnv({ tmpdir: privateTmp, hostTmpdir: hostTmp }), args: ['--json'] });
  assert.equal(result.status, 0, `reap exited ${result.status}: ${result.stdout}${result.stderr}`);
  const parsed = JSON.parse(result.stdout);
  assert.deepEqual(parsed.reaped, [{ slot: 3, pid: deadPid }], 'reap must reclaim the CTM_TEST_HOST_TMPDIR broker');
  assert.equal(fs.existsSync(hostSlotDir), false, 'the host-root dead slot must be reclaimed');
 // The private TMPDIR's own broker is a DIFFERENT directory -- neither read nor reaped.
  assert.equal(fs.existsSync(privateSlotDir), true, 'the private-TMPDIR broker must be untouched');
  assert.ok(fs.existsSync(path.join(privateSlotDir, 'owner.json')), 'the private-TMPDIR owner stamp must survive');
});
