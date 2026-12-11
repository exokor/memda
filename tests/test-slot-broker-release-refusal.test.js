'use strict';
// The refusal branches of the slot broker's verified removal name themselves.
//
// A refused release used to be invisible: `_verifiedRemove` (tools/test-slot-broker/init/02.js)
// and `releasePortBlocks` (tools/test-slot-broker/parts/01-project-observed.js) both returned a
// bare `false`, which the launcher's `normalizeReleaseReceipt` collapsed into
// `{ok:false,retryable:true}` -- so a past incident (a PASSING file whose release
// was refused twice inside 0.35 s, with no `LREL_*` note and no `displaced live owner` line)
// could not be attributed to a branch. Each branch now writes exactly ONE
// `[slot-broker] release refused reason=<branch> ... path=<dir>` line, deduped per
// (reason, path) per process.
//
// Unit tier: no real processes (kill is an injected double), every directory is a private
// temp dir, and every provoked branch is reached through the broker's own removal seam.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { HostSlotBroker } = require('../tools/test-slot-broker');
const projectObserved = require('../tools/test-slot-broker/parts/01-project-observed');
const { pidScope, encodeBrokerRecord } = require('../tools/test-broker-context');

const SCOPE = pidScope();
// A record from THIS host's PID domain, so a fixture "foreign" claim is compared by
// identity (pid/since/...) rather than being retained as an uncomparable legacy row.
function scoped(record) {
  if (record && Object.prototype.hasOwnProperty.call(record, 'pidScope')) return record;
  return { ...record, pidScope: SCOPE };
}

const tmpDirs = [];
function tmpDir(label) {
  fs.mkdirSync(os.tmpdir(), { recursive: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `release-refusal-${label}-`));
  tmpDirs.push(dir);
  return dir;
}
test.after(() => { for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function alwaysAliveKill() { return () => true; }

// The refusal log is process-lifetime by design; reset it per case so assertions are
// order-independent (the same (reason, path) is provoked by more than one case).
test.beforeEach(() => projectObserved.__resetReleaseRefusalLog());

// Capture fd-2 writes around ONE synchronous call. `_verifiedRemove`/`releasePortBlocks`
// are synchronous, so nothing is lost between the swap and the restore.
function captureStderr(fn) {
  let out = '';
  const original = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => { out += String(chunk); void rest; return true; };
  try { fn(); } finally { process.stderr.write = original; }
  return out;
}

function makeBroker({ dir, portBlockDir, fs: fsImpl = fs, capacity = 1, pid = 51 }) {
  return new HostSlotBroker({
    dir, ...(portBlockDir ? { portBlockDir } : {}), capacity, kill: alwaysAliveKill(), fs: fsImpl,
    owner: { pid, ppid: 1, worktree: '/worktree' },
  });
}

function acquireOne(broker, phase = 'p') {
  return broker._tryAcquireVector(phase, broker._resourceRequest({ cpuSlots: 1, ports: false }));
}

function refusalLine(out, reason) {
  return out.split('\n').find((line) => line.includes('release refused') && line.includes(`reason=${reason}`)) || '';
}

test('reason=record-mismatch: a slot whose on-disk record is no longer this claim names the branch and the differing identity fields', async () => {
  const dir = tmpDir('mismatch');
  const broker = makeBroker({ dir });
  const lease = acquireOne(broker);
  const slotDir = path.join(dir, String(lease.slot));
  const mine = lease.records[0].record;
  // Simulate a foreign process having reaped-and-reclaimed this exact slot between our
  // acquire() and our release(): the directory now carries a DIFFERENT claim's record.
  const foreign = scoped({ pid: 999999, ppid: 1, worktree: '/y', phase: 'foreign', since: new Date().toISOString(), requestId: 'foreign-req', delegationNonce: 'foreign-nonce' });
  fs.writeFileSync(path.join(slotDir, 'owner.json'), JSON.stringify(encodeBrokerRecord(foreign, 'owner')));

  let removed;
  const out = captureStderr(() => { removed = broker._verifiedRemove(slotDir, mine); });

  assert.equal(removed, false, 'a mismatched record must never be removed');
  const line = refusalLine(out, 'record-mismatch');
  assert.notEqual(line, '', `expected a record-mismatch refusal line, got: ${JSON.stringify(out)}`);
  assert.match(line, /^\[slot-broker\] release refused reason=record-mismatch /, 'the line names the branch');
  assert.match(line, / fields=/, 'a mismatch names the compared fields');
  assert.match(line, /pid/, 'the identity fields that differ are named (values are never printed)');
  assert.match(line, new RegExp(` path=${slotDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`), 'the line names the refused path');
  assert.equal(fs.existsSync(slotDir), true, 'the foreign claim is left exactly where it was');
});

test('reason=record-mismatch: a MISSING stamp is reported as absent, and a CORRUPT one as unreadable', async () => {
  const dir = tmpDir('unreadable');
  const broker = makeBroker({ dir });
  const lease = acquireOne(broker);
  const slotDir = path.join(dir, String(lease.slot));
  const mine = lease.records[0].record;

  fs.rmSync(path.join(slotDir, 'owner.json')); // the dir is present but its stamp is gone
  let removed;
  const absent = captureStderr(() => { removed = broker._verifiedRemove(slotDir, mine); });
  assert.equal(removed, false);
  assert.match(refusalLine(absent, 'record-mismatch'), / observed=absent/, 'a missing stamp is reported as absent');

  // A torn/corrupt stamp reads as UNREADABLE, which is named as such rather than as a
  // fabricated field diff against a record the broker could not even parse.
  projectObserved.__resetReleaseRefusalLog();
  fs.writeFileSync(path.join(slotDir, 'owner.json'), 'not json');
  const corrupt = captureStderr(() => { removed = broker._verifiedRemove(slotDir, mine); });
  assert.equal(removed, false);
  assert.match(refusalLine(corrupt, 'record-mismatch'), / fields=unreadable/, 'a corrupt stamp is named unreadable');
});

test('reason=staging: a tombstone container that cannot be created refuses with the staging branch', async () => {
  const dir = tmpDir('staging');
  const wrapped = Object.create(fs);
  wrapped.mkdirSync = (target, ...rest) => {
    if (String(target).includes('.dead-')) { const error = new Error('denied'); error.code = 'EACCES'; throw error; }
    return fs.mkdirSync(target, ...rest);
  };
  wrapped.mkdtempSync = () => { const error = new Error('denied'); error.code = 'EACCES'; throw error; };
  const broker = makeBroker({ dir, fs: wrapped });
  const lease = await broker._tryAcquireVector('p', broker._resourceRequest({ cpuSlots: 1, ports: false }));
  const slotDir = path.join(dir, String(lease.slot));
  const mine = lease.records[0].record;

  let removed;
  const out = captureStderr(() => { removed = broker._verifiedRemove(slotDir, mine); });
  assert.equal(removed, false, 'no container means no removal');
  assert.notEqual(refusalLine(out, 'staging'), '', `expected a staging refusal line, got: ${JSON.stringify(out)}`);
  assert.equal(fs.existsSync(slotDir), true, 'the claim is untouched when the staging dir cannot be made');
});

test('reason=rename-<code>: a non-ENOENT rename failure names the errno', async () => {
  const dir = tmpDir('rename');
  const wrapped = Object.create(fs);
  wrapped.renameSync = (from, to) => {
    if (path.basename(to) === 'lease') { const error = new Error('resource busy'); error.code = 'EBUSY'; throw error; }
    return fs.renameSync(from, to);
  };
  const broker = makeBroker({ dir, fs: wrapped });
  const lease = await broker._tryAcquireVector('p', broker._resourceRequest({ cpuSlots: 1, ports: false }));
  const slotDir = path.join(dir, String(lease.slot));
  const mine = lease.records[0].record;

  let removed;
  const out = captureStderr(() => { removed = broker._verifiedRemove(slotDir, mine); });
  assert.equal(removed, false);
  assert.match(refusalLine(out, 'rename-EBUSY'), /reason=rename-EBUSY/, `expected rename-EBUSY, got: ${JSON.stringify(out)}`);
  assert.equal(fs.existsSync(slotDir), true);
});

test('reason=present-after-enoent: a rename that reports ENOENT while the path is still there is named, not treated as removed', async () => {
  const dir = tmpDir('present');
  const wrapped = Object.create(fs);
  wrapped.renameSync = (from, to) => {
    if (path.basename(to) === 'lease') { const error = new Error('no such file or directory'); error.code = 'ENOENT'; throw error; }
    return fs.renameSync(from, to);
  };
  const broker = makeBroker({ dir, fs: wrapped });
  const lease = await broker._tryAcquireVector('p', broker._resourceRequest({ cpuSlots: 1, ports: false }));
  const slotDir = path.join(dir, String(lease.slot));
  const mine = lease.records[0].record;

  let removed;
  const out = captureStderr(() => { removed = broker._verifiedRemove(slotDir, mine); });
  assert.equal(removed, false, 'a present path after an ENOENT rename is NOT a completed removal');
  assert.notEqual(refusalLine(out, 'present-after-enoent'), '', `expected present-after-enoent, got: ${JSON.stringify(out)}`);
  assert.equal(fs.existsSync(slotDir), true, 'the claim stays exactly where it was');
});

test('reason=displaced: a claim displaced between the compare and the rename names the branch when it is restored', async () => {
  const dir = tmpDir('displaced');
  const liveRecord = scoped({ pid: 4321, ppid: 1, worktree: '/z', phase: 'reclaimed', since: new Date().toISOString(), requestId: 'live-req' });
  let swapped = false;
  const wrapped = Object.create(fs);
  wrapped.renameSync = (from, to) => {
    if (!swapped && /^\d+$/.test(path.basename(from)) && path.basename(to) === 'lease' && path.basename(path.dirname(to)).startsWith('.dead-')) {
      swapped = true; // the interleaving: a foreign process reclaims `from` just before our rename lands
      fs.writeFileSync(path.join(from, 'owner.json'), JSON.stringify(encodeBrokerRecord(liveRecord, 'owner')));
    }
    return fs.renameSync(from, to);
  };
  const broker = makeBroker({ dir, fs: wrapped });
  const lease = await broker._tryAcquireVector('p', broker._resourceRequest({ cpuSlots: 1, ports: false }));
  const slotDir = path.join(dir, String(lease.slot));
  const mine = lease.records[0].record;

  let removed;
  const out = captureStderr(() => { removed = broker._verifiedRemove(slotDir, mine); });
  assert.equal(swapped, true, 'the injected fs must have simulated the interleaving');
  assert.equal(removed, false, 'a displaced live claim is never removed');
  assert.notEqual(refusalLine(out, 'displaced'), '', `expected a displaced refusal line, got: ${JSON.stringify(out)}`);
  assert.equal(fs.existsSync(slotDir), true, 'the displaced live claim is renamed back into place');
  const restored = broker._readOwner(path.join(slotDir, 'owner.json'));
  assert.equal(restored.pid, 4321, 'the restored dir carries the LIVE stamp');
});

test('reason=block-half-written: a port block present with no owner.json is named, retained, and logged once', () => {
  const dir = tmpDir('block');
  const portBlockDir = path.join(dir, 'port-blocks');
  const broker = makeBroker({ dir, portBlockDir });
  const blockPath = path.join(portBlockDir, '3');
  fs.mkdirSync(blockPath, { recursive: true }); // the dir exists, but its owner.json never landed
  const remainingBlocks = new Map([[3, { pid: 1, ppid: 1, since: '2020-01-01T00:00:00.000Z' }]]);
  const remainingSlots = new Set(); // slot 3 is already gone, so its block is due back

  let cleared;
  const out = captureStderr(() => { cleared = projectObserved.releasePortBlocks.call(broker, remainingBlocks, remainingSlots); });

  assert.equal(cleared, false, 'a block that could not be verified removed is not reported cleared');
  assert.equal(remainingBlocks.size, 1, 'the unremovable block stays tracked for a later retry');
  const line = refusalLine(out, 'block-half-written');
  assert.notEqual(line, '', `expected a block-half-written refusal line, got: ${JSON.stringify(out)}`);
  assert.match(line, new RegExp(` path=${blockPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`), 'the line names the block path');
  assert.equal(fs.existsSync(blockPath), true, 'the half-written block is retained, never recursively removed');

  // The dedupe is what keeps a per-poll retry from flooding the gate log: a second refusal
  // for the SAME (reason, path) writes nothing more, and the first line still stands.
  const second = captureStderr(() => { projectObserved.releasePortBlocks.call(broker, remainingBlocks, remainingSlots); });
  assert.equal(refusalLine(second, 'block-half-written'), '', 'the same refusal is logged exactly once');
});

test('reaping a dead holder releases its port block too -- the block is stamped by its OWN _claimDir call, so its `since` is not the slot\'s', async () => {
  const dir = tmpDir('reap-block');
  const portBlockDir = path.join(dir, 'port-blocks');
  // A fake clock that advances on EVERY read: the slot dir and the port-block dir of ONE
  // claim are written by two separate _claimDir calls, so their `since` stamps differ -- the
  // ordinary under-load case. Pid 100 reads as dead, so the reap path removes the slot and is
  // then responsible for the block (no _vectorLease release map exists here).
  let clock = 0;
  const now = () => { clock += 5; return clock; };
  const broker = new HostSlotBroker({
    dir, portBlockDir, capacity: 1, kill: (pid) => { if (pid === 100) { const e = new Error('gone'); e.code = 'ESRCH'; throw e; } return true; },
    now, owner: { pid: 100, ppid: 1, worktree: '/w' },
  });
  const lease = broker._tryAcquireVector('p', broker._resourceRequest({ cpuSlots: 1, ports: true }));
  const slot = lease.slot;
  const slotDir = path.join(dir, String(slot));
  const blockPath = path.join(portBlockDir, String(slot));
  assert.equal(fs.existsSync(path.join(blockPath, 'owner.json')), true, 'the port block was claimed');
  const slotSince = broker._readOwner(path.join(slotDir, 'owner.json')).since;
  const blockSince = broker._readOwner(path.join(blockPath, 'owner.json')).since;
  assert.notEqual(slotSince, blockSince, 'the two stamps of ONE claim differ under an advancing clock -- the defect precondition');

  const out = captureStderr(() => { broker._reapIfDead(slotDir); });

  assert.equal(fs.existsSync(slotDir), false, 'the dead holder\'s slot is reaped');
  assert.equal(fs.existsSync(blockPath), false, 'and its port block is released WITH it, not left orphaned in the host registry');
  assert.equal(refusalLine(out, 'record-mismatch'), '', `releasing a claim's own block must not be refused: ${JSON.stringify(out)}`);
});

test('the refusal line is one line per (reason, path), and a DIFFERENT reason on the same path still logs', async () => {
  const dir = tmpDir('dedupe');
  const broker = makeBroker({ dir });
  const lease = acquireOne(broker);
  const slotDir = path.join(dir, String(lease.slot));
  const mine = lease.records[0].record;
  fs.writeFileSync(path.join(slotDir, 'owner.json'), JSON.stringify(encodeBrokerRecord(scoped({ pid: 999999, since: new Date().toISOString(), requestId: 'r' }), 'owner')));

  const first = captureStderr(() => { broker._verifiedRemove(slotDir, mine); });
  const again = captureStderr(() => { broker._verifiedRemove(slotDir, mine); });
  assert.equal(first.split('\n').filter((l) => l.includes('release refused')).length, 1, 'the first refusal writes one line');
  assert.equal(again.trim(), '', 'a repeat of the same refusal writes nothing');

  // A different branch on the SAME path is a different fact and must still be logged.
  fs.writeFileSync(path.join(slotDir, 'owner.json'), JSON.stringify(encodeBrokerRecord(mine, 'owner')));
  const wrapped = Object.create(fs);
  wrapped.renameSync = (from, to) => {
    if (path.basename(to) === 'lease') { const error = new Error('busy'); error.code = 'EBUSY'; throw error; }
    return fs.renameSync(from, to);
  };
  const broker2 = makeBroker({ dir, fs: wrapped });
  const different = captureStderr(() => { broker2._verifiedRemove(slotDir, mine); });
  assert.equal(different.split('\n').filter((l) => l.includes('release refused')).length, 1, 'a different refusal reason on the same path is still reported');
  assert.match(different, /reason=rename-EBUSY/, 'and it names the new branch');
});
