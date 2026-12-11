'use strict';

// The machine-level program batch gate SLOT — "at most one program batch gate per machine at a
// time, and lane pre-checks never run while a batch gate runs on the same machine".
//
// Contract: two batch acquirers on one machine are serialized (the second waits until the first
// releases); a lane `wait-free` waits while a batch holds the slot and proceeds after the
// release; a dead-pid holder is reclaimed.
//
// Every test runs against a throwaway `--dir` under os.tmpdir(), so nothing here touches the real
// machine slot, and every "live holder" pid is a spawned child this test owns and kills.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawn, spawnSync } = require('node:child_process');

const slot = require('../tools/program-gate-slot');
// The shared condition poller is the ONE way to wait in a test — never a bare delay.
const { waitFor } = require('../tools/wait-for');

const REAL_HELPER = require('../packages/shared/repo-root').binScript('program-gate-slot.js', __dirname, { root: path.resolve(__dirname, '..') });
const TREE = 'b'.repeat(40);

function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-slot-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A live pid this test owns: a node child that just waits, killed on teardown. */
function liveChild(t) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  t.after(() => { try { child.kill('SIGKILL'); } catch (error) { /* expected: already gone */ } });
  return child;
}

function cli(args) {
  const result = spawnSync(process.execPath, [REAL_HELPER, ...args], { encoding: 'utf8' });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function holderOf(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, slot.HOLDER_FILENAME), 'utf8'));
}

// --- the lock itself ------------------------------------------------------------------------------

test('acquire writes the {pid, batchId, tree, startedAtMs} holder into an atomic mkdir lock', (t) => {
  const dir = path.join(tempDir(t), 'program-gate-slot');
  const result = slot.acquireSlot({ dir, batchId: 'bat_1', tree: TREE, pid: process.pid });
  assert.equal(result.ok, true, JSON.stringify(result));
  const holder = holderOf(dir);
  assert.deepEqual(Object.keys(holder).sort(), ['batchId', 'pid', 'startedAtMs', 'tree']);
  assert.equal(holder.batchId, 'bat_1');
  assert.equal(holder.tree, TREE);
  assert.equal(holder.pid, process.pid);
  assert.equal(typeof holder.startedAtMs, 'number');
  // No tmp file survives the holder write.
  assert.deepEqual(fs.readdirSync(dir), [slot.HOLDER_FILENAME]);
});

test('the default slot lives under ${XDG_STATE_HOME}/ctm-memda/program-gate-slot, else ~/.local/state', () => {
  assert.equal(slot.slotDirFor({ env: { XDG_STATE_HOME: '/tmp/xdg' } }), path.join('/tmp/xdg', 'ctm-memda', 'program-gate-slot'));
  assert.equal(slot.slotDirFor({ env: { HOME: '/home/someone' } }), path.join('/home/someone', '.local', 'state', 'ctm-memda', 'program-gate-slot'));
  // An explicit --dir always wins (tests, and a caller that owns its own root).
  assert.equal(slot.slotDirFor({ dir: '/tmp/explicit', env: { XDG_STATE_HOME: '/tmp/xdg' } }), '/tmp/explicit');
});

// --- serialization --------------------------------------------------------------------------------

test('a second acquirer waits for the first holder and takes the slot only after the release', async (t) => {
  const dir = path.join(tempDir(t), 'program-gate-slot');
  const holderChild = liveChild(t);
  assert.equal(slot.acquireSlot({ dir, batchId: 'bat_first', tree: TREE, pid: holderChild.pid }).ok, true);

  // The second acquirer is a REAL process (the CLI the hook calls), waiting on the live holder.
  const waiter = spawn(process.execPath, [
    REAL_HELPER, 'acquire', '--dir', dir, '--batch', 'bat_second', '--tree', TREE, '--pid', String(process.pid), '--wait-ms', '20000',
  ], { encoding: 'utf8' });
  let waitedOut = '';
  waiter.stdout.on('data', (chunk) => { waitedOut += String(chunk); });
  const exited = new Promise((resolve) => waiter.on('exit', resolve));
  // Wait on the CAUSAL barrier, never on a delay — the acquirer's own "waiting for" line is
  // printed only after it has read the live holder and chosen to wait, which is exactly the state
  // under test (a sleep would be a guess about how long that takes).
  await waitFor(() => waitedOut.includes('waiting for the program batch gate: batch=bat_first'), {
    label: 'the second acquirer reports the live holder it is waiting for',
  });
  assert.equal(holderOf(dir).batchId, 'bat_first', 'the second acquirer did not steal the live slot');

  assert.equal(slot.releaseSlot({ dir, pid: holderChild.pid }).released, true);
  const code = await exited;
  assert.equal(code, 0, waitedOut);
  assert.equal(holderOf(dir).batchId, 'bat_second', 'the waiter took the slot after the release');
});

test('an acquirer that runs out its bounded wait exits 75 and leaves the holder alone', (t) => {
  const dir = path.join(tempDir(t), 'program-gate-slot');
  const holderChild = liveChild(t);
  assert.equal(slot.acquireSlot({ dir, batchId: 'bat_busy', tree: TREE, pid: holderChild.pid }).ok, true);

  const result = cli(['acquire', '--dir', dir, '--batch', 'bat_late', '--tree', TREE, '--pid', String(process.pid), '--wait-ms', '300']);
  assert.equal(result.code, 75, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /slot busy \(timeout\)/);
  assert.match(result.stdout, /batch=bat_busy/);
  assert.equal(holderOf(dir).batchId, 'bat_busy', 'a timed-out acquirer never takes a live holder\'s slot');
});

test('a lane wait-free waits while a batch holds the slot and exits 0 after the release', async (t) => {
  const dir = path.join(tempDir(t), 'program-gate-slot');
  const holderChild = liveChild(t);
  assert.equal(slot.acquireSlot({ dir, batchId: 'bat_batch', tree: TREE, pid: holderChild.pid }).ok, true);

  const waiter = spawn(process.execPath, [REAL_HELPER, 'wait-free', '--dir', dir, '--wait-ms', '20000'], { encoding: 'utf8' });
  let out = '';
  waiter.stdout.on('data', (chunk) => { out += String(chunk); });
  const exited = new Promise((resolve) => waiter.on('exit', resolve));
  // The holder line IS the causal barrier — wait-free prints it only after it has seen the
  // live holder and decided to wait, so no fixed delay is needed (or wanted) here.
  await waitFor(() => out.includes('the program batch gate holds the machine slot: batch=bat_batch'), {
    label: 'wait-free reports the holder it is waiting on',
  });
  assert.equal(waiter.exitCode, null, 'still waiting while the batch holds the slot');

  assert.equal(slot.releaseSlot({ dir, pid: holderChild.pid }).released, true);
  const code = await exited;
  assert.equal(code, 0, out);
  assert.match(out, /slot free/);
});

test('wait-free on a free machine exits 0 immediately and prints nothing', (t) => {
  const dir = path.join(tempDir(t), 'program-gate-slot');
  const result = cli(['wait-free', '--dir', dir, '--wait-ms', '50']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /slot free\n$/);
});

test('wait-free exits 75 when the batch gate outlives its bound', (t) => {
  const dir = path.join(tempDir(t), 'program-gate-slot');
  const holderChild = liveChild(t);
  assert.equal(slot.acquireSlot({ dir, batchId: 'bat_busy', tree: TREE, pid: holderChild.pid }).ok, true);
  const result = cli(['wait-free', '--dir', dir, '--wait-ms', '300']);
  assert.equal(result.code, 75);
  assert.match(result.stdout, /slot still held after \d+ms: batch=bat_busy/);
});

// --- staleness ------------------------------------------------------------------------------------

test('a holder whose pid is dead is reclaimed by the next acquirer', (t) => {
  const dir = path.join(tempDir(t), 'program-gate-slot');
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8' });
  assert.equal(dead.status, 0);
  const deadPid = dead.pid;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, slot.HOLDER_FILENAME), `${JSON.stringify({ pid: deadPid, batchId: 'bat_dead', tree: TREE, startedAtMs: 1 })}\n`);

  assert.equal(slot.isPidAlive(deadPid), false, 'the fixture pid must really be gone');
  const result = slot.acquireSlot({ dir, batchId: 'bat_live', tree: TREE, pid: process.pid, waitMs: 2000 });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(holderOf(dir).batchId, 'bat_live');
});

test('a just-created directory with no holder record yet is NOT stolen inside the grace period', (t) => {
  const dir = path.join(tempDir(t), 'program-gate-slot');
  fs.mkdirSync(dir, { recursive: true });
  // No holder.json: within the grace period this is "the writer is mid-claim", not staleness.
  assert.equal(slot.holderStale(dir, null, Date.now()), false);
  // ...and past it, it is reclaimable, so a crashed mkdir never wedges the machine forever.
  assert.equal(slot.holderStale(dir, null, Date.now() + slot.HOLDER_GRACE_MS + 1), true);
});

test('release is a no-op for a holder that is not the caller', (t) => {
  const dir = path.join(tempDir(t), 'program-gate-slot');
  const holderChild = liveChild(t);
  assert.equal(slot.acquireSlot({ dir, batchId: 'bat_1', tree: TREE, pid: holderChild.pid }).ok, true);
  const result = slot.releaseSlot({ dir, pid: process.pid });
  assert.equal(result.released, false);
  assert.equal(result.reason, 'not_holder');
  assert.equal(holderOf(dir).batchId, 'bat_1', 'another run\'s slot is never released by mistake');
});

// --- the batch-id hand-off ------------------------------------------------------------------------

test('batch-id prints CTM_PROGRAM_BATCH_GATE and is empty for an ordinary commit', () => {
  const withId = spawnSync(process.execPath, [REAL_HELPER, 'batch-id'], {
    encoding: 'utf8', env: { ...process.env, CTM_PROGRAM_BATCH_GATE: 'bat_0123456789abcdef' },
  });
  assert.equal(withId.status, 0, withId.stderr);
  assert.equal(withId.stdout, 'bat_0123456789abcdef\n');

  const withoutId = spawnSync(process.execPath, [REAL_HELPER, 'batch-id'], {
    encoding: 'utf8', env: { ...process.env, CTM_PROGRAM_BATCH_GATE: '' },
  });
  assert.equal(withoutId.status, 0, withoutId.stderr);
  assert.equal(withoutId.stdout, '', 'an ordinary commit takes no program slot');
  assert.equal(slot.batchIdFromEnv({ CTM_PROGRAM_BATCH_GATE: '  bat_x  ' }), 'bat_x');
});

test('an unknown verb or argument is a usage error, never a silent success', () => {
  assert.equal(cli(['--nope']).code, 2);
  assert.equal(cli(['acquire', '--dir', '/tmp/never', '--nope']).code, 2);
  const noBatch = cli(['acquire', '--dir', '/tmp/never']);
  assert.equal(noBatch.code, 2);
  assert.match(noBatch.stderr, /requires --batch/);
});
