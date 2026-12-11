'use strict';
// the TRAIN's cross-process claim, the other half of the handoff fix whose verifier half is
// `tests/landing-merge-first.test.js`'s verifier-claim block.
//
// Pure unit cases over the file itself — no repository, no git child, no gate: the claim is one small
// JSON document under the landing dir, and everything that reads it (queue-batches' reap, train-async's
// gate question, the reference-transaction guard) is asserted where it lives. Liveness is decided by
// `state.pidIsAlive`, whose probe is passed in explicitly, so nothing here needs a live child of its own.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const trainClaim = require('../lib/landing/train-claim');
const state = require('../lib/landing/state');

const tmpDirs = [];

after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      /* expected: a fixture directory already removed — the OS tmp dir is swept regardless */
    }
  }
});

// The landing root as every other piece of landing state spells it: a bare directory. The claim needs
// nothing else (`state.writeJsonAtomic` creates it).
function claimRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-train-claim-'));
  tmpDirs.push(dir);
  return dir;
}

// The first pid in a high, unwatched range that is NOT alive: `process.ppid` is the live-foreign idiom
// here (the test runner is alive for the whole file) and this is its dead counterpart.
function deadPid() {
  for (let pid = 40000; pid < 44000; pid += 1) if (!state.pidIsAlive(pid, process.kill)) return pid;
  throw new Error('no dead pid found in 40000..44000');
}

describe('train-claim — the on-disk claim', () => {
  test('acquire writes the record with the runner’s live lease token', () => {
    const root = claimRoot();
    assert.strictEqual(trainClaim.read(root), null, 'nothing is claimed to begin with');
    assert.strictEqual(trainClaim.acquire(root, { token: 'lease-token-1', trainId: 'train-abc', jobIds: ['a', 'b'], base: 'f'.repeat(40) }), true);
    const record = trainClaim.read(root);
    assert.strictEqual(record.contract, 1);
    assert.strictEqual(record.pid, process.pid);
    assert.strictEqual(record.token, 'lease-token-1');
    assert.strictEqual(record.trainId, 'train-abc');
    assert.deepStrictEqual(record.jobIds, ['a', 'b']);
    assert.strictEqual(record.base, 'f'.repeat(40));
    assert.match(record.since, /^\d{4}-\d{2}-\d{2}T/);
    assert.strictEqual(trainClaim.foreignLive(root), null, 'our own claim is never "foreign"');
    assert.strictEqual(trainClaim.claimPath(root), path.join(root, 'train-claim.json'), 'the file the guard reads');
    assert.strictEqual(trainClaim.FILENAME, 'train-claim.json');
  });

  test('acquire defaults the optional fields instead of writing undefined', () => {
    const root = claimRoot();
    trainClaim.acquire(root, {});
    const record = trainClaim.read(root);
    assert.strictEqual(record.token, null);
    assert.strictEqual(record.trainId, null);
    assert.strictEqual(record.base, null);
    assert.deepStrictEqual(record.jobIds, []);
  });

  test('release removes the claim only while it is still ours, and never rejects', async () => {
    const root = claimRoot();
    trainClaim.acquire(root, { token: 'mine', trainId: 'train-1', jobIds: ['a'] });
    assert.strictEqual(await trainClaim.release(root, process.ppid), false, 'a claim that is not ours is not removed');
    assert.strictEqual(trainClaim.read(root).pid, process.pid, 'and it is left exactly as it was');
    assert.strictEqual(await trainClaim.release(root), true);
    assert.strictEqual(trainClaim.read(root), null);
    assert.strictEqual(await trainClaim.release(root), false, 'a second release is a no-op, not a throw');
  });

  test('a claim naming a dead pid is stale: ignored, and overwritten by the next acquire', () => {
    const root = claimRoot();
    const dead = deadPid();
    trainClaim.acquire(root, { token: 'dead-token', trainId: 'train-dead', jobIds: ['x'], pid: dead });
    assert.strictEqual(state.pidIsAlive(dead, process.kill), false, 'the probe pid is not alive');
    assert.strictEqual(trainClaim.foreignLive(root), null, 'a dead holder blocks nothing');
    assert.strictEqual(trainClaim.acquire(root, { token: 'live-token', trainId: 'train-live', jobIds: ['y'] }), true);
    assert.strictEqual(trainClaim.read(root).token, 'live-token', 'the stale record was overwritten');
  });

  test('a LIVE foreign holder refuses the acquire and is left byte-identical', () => {
    const root = claimRoot();
    assert.strictEqual(trainClaim.acquire(root, { token: 'theirs', trainId: 'train-theirs', jobIds: ['a'], pid: process.ppid }), true);
    assert.strictEqual(trainClaim.acquire(root, { token: 'mine', trainId: 'train-mine', jobIds: ['b'] }), false, 'no write while another live process gates');
    const kept = trainClaim.read(root);
    assert.deepStrictEqual(
      { pid: kept.pid, token: kept.token, trainId: kept.trainId, jobIds: kept.jobIds },
      { pid: process.ppid, token: 'theirs', trainId: 'train-theirs', jobIds: ['a'] },
    );
    // Reads the members out of exactly this record, so the ids survive the read.
    assert.deepStrictEqual(trainClaim.foreignLive(root).jobIds, ['a']);
  });

  test('an unreadable claim file reads as absent, never as somebody else’s train', () => {
    const root = claimRoot();
    fs.writeFileSync(trainClaim.claimPath(root), '{ not json');
    assert.strictEqual(trainClaim.read(root), null);
    assert.strictEqual(trainClaim.foreignLive(root), null);
    assert.strictEqual(trainClaim.acquire(root, { token: 'x' }), true, 'and it can be overwritten');
    assert.strictEqual(trainClaim.read(root).token, 'x');
  });

  test('a record with a non-numeric pid is never a live foreign holder', () => {
    const root = claimRoot();
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(trainClaim.claimPath(root), `${JSON.stringify({ contract: 1, pid: String(process.ppid), token: 'x' })}\n`);
    assert.strictEqual(trainClaim.foreignLive(root), null);
  });
});

// ================================================================================================
// The claim is PUBLISHED atomically (the cross-process race itself lives in
// tests-integration/landing-lease.test.js, next to the two-process race: a file that spawns child
// processes is integration-tier by `tools/classify-test-tier.js`, and this file is unit-tier).
// ================================================================================================

describe('how `acquire` writes the claim (under the named train-claim mutex)', () => {
  test('the claim is the one file the write leaves behind (no staging or mutex residue)', () => {
    const root = claimRoot();
    assert.strictEqual(trainClaim.acquire(root, { token: 'atomic-token', trainId: 'train-atomic', jobIds: ['a'] }), true);
    // The claim is a REGULAR FILE (a hard link is) and is the ONLY thing left in the landing dir: the
    // staging name it was linked from is unlinked on every path, winning or losing.
    assert.deepStrictEqual(fs.readdirSync(root), ['train-claim.json'], 'one claim file, no staging residue');
    assert.strictEqual(fs.statSync(trainClaim.claimPath(root)).isFile(), true);
    assert.strictEqual(fs.statSync(trainClaim.claimPath(root)).nlink, 1, 'the staging name is gone, so one link remains');
    assert.strictEqual(trainClaim.read(root).token, 'atomic-token');
  });

  test('re-acquiring while WE hold the claim re-takes the name (the same-pid case the check-then-write had)', async () => {
    const root = claimRoot();
    assert.strictEqual(trainClaim.acquire(root, { token: 'first', trainId: 'train-1' }), true);
    // Same process: the record is neither foreign nor live-foreign — it is OURS — so the EEXIST path
    // must resolve it by replacing it, exactly as the last-writer-wins write did.
    assert.strictEqual(trainClaim.acquire(root, { token: 'second', trainId: 'train-2' }), true);
    assert.strictEqual(trainClaim.read(root).token, 'second');
    assert.deepStrictEqual(fs.readdirSync(root), ['train-claim.json'], 'still no staging residue');
    assert.strictEqual(await trainClaim.release(root), true);
    assert.strictEqual(trainClaim.read(root), null);
  });

  test('a claim replaced between the EEXIST read and the removal is never deleted', async () => {
    const root = claimRoot();
    // A LIVE foreign holder: `acquire` must not remove it, and must not write its own record over it.
    trainClaim.acquire(root, { token: 'theirs', trainId: 'train-theirs', jobIds: ['a'], pid: process.ppid });
    const before = fs.readFileSync(trainClaim.claimPath(root), 'utf8');
    assert.strictEqual(trainClaim.acquire(root, { token: 'mine', trainId: 'train-mine' }), false);
    assert.strictEqual(fs.readFileSync(trainClaim.claimPath(root), 'utf8'), before, 'byte-identical');
  });
});
