'use strict';

// @test-inputs: ../lib/landing/admission-stop.js ../lib/landing/train-async.js ../lib/landing/merge-first-refresh.js ../lib/landing/stop.js

// a stop that reaches a MERGE-FIRST admission while its refresh
// entry runs must requeue the job, and the runner must KEEP DRAINING, even while a post-merge verifier is
// still running. an urgent submit's PREEMPT no longer stops an admission at all (it takes a minute
// or two; the urgent job is simply next), so the stop case is driven by `land requeue`.
//
// The failure shape: the refresh entry was stopped by the preempt, merge-first-refresh rethrew `stopped`, and
// with no stop checkpoint on the merge-first route the error reached the drain loop's exit `finally`. That
// `finally` awaits the running verifier while it holds the lease, so nothing was admitted for the length of
// the verifier run. This case reproduces the shape with real `bin/land.js` processes in a scratch
// repository: the verifier's gate is HELD open (a `verify-*` gate waits for `verify-release`) for the
// whole case, a refresh entry blocks on a sentinel file until the test releases it, and every job must
// land while that verifier gate is still held.
//
// Tier: integration, scratch repositories under os.tmpdir() with the shared sentinel gate. No port, never
// this repository's own `.ctm.json`.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { createWorldRegistry } = require('../tests/helpers/landing-world');
const lease = require('../lib/landing/lease');

const {
  mkWorld, makeBranch, addWorktree, recordProofFor, advanceTarget, landAsync, payloadOf,
  sentinelPath, runOk, waitUntil, waitTerminal, killChildren, cleanup,
} = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

const SOURCE = 'src.txt';
const DERIVED = 'derived.txt';

// mkWorld's sentinel-gated repository plus one `landing.refresh` entry. While `<sentinel>/refresh-hold`
// exists, the FIRST refresh that runs marks `refresh-started` and then waits for `refresh-release`; every
// later refresh (and every refresh without the hold) derives the file at once.
function mkPreemptWorld() {
  const sentinel = path.join(__dirname, 'fixtures', 'landing', 'gate-sentinel.sh');
  // The world's ONE gate command: a VERIFIER gate (`LAND_JOB=verify-…`) marks `verify-started` and waits
  // for `verify-release`; every gate then runs the shared sentinel. Only the verifier is ever held.
  const gateRun = [
    'case "$LAND_JOB" in verify-*)',
    'touch "$LAND_SENTINEL_DIR/verify-started";',
    'while [ ! -e "$LAND_SENTINEL_DIR/verify-release" ]; do sleep 0.2; done;;',
    'esac;',
    `/bin/sh '${sentinel}'`,
  ].join(' ');
  const world = mkWorld({ gateRun, gateTimeoutSeconds: 600 });
  const dir = world.sentinelDir;
  const q = (name) => `'${path.join(dir, name)}'`;
  const run = [
    `if [ -e ${q('refresh-hold')} ] && [ ! -e ${q('refresh-started')} ]; then`,
    `touch ${q('refresh-started')};`,
    `while [ ! -e ${q('refresh-release')} ]; do sleep 0.2; done;`,
    'fi;',
    `cp ${SOURCE} ${DERIVED}`,
  ].join(' ');
  const file = path.join(world.repo, '.ctm.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config.landing.refresh = [{ paths: [DERIVED], run }];
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  fs.writeFileSync(path.join(world.repo, SOURCE), 'source-base\n');
  fs.writeFileSync(path.join(world.repo, DERIVED), 'source-base\n');
  runOk(world.repo, ['add', '-A']);
  runOk(world.repo, ['commit', '-qm', 'fixture: a refresh entry that can be held']);
  world.base = runOk(world.repo, ['rev-parse', 'main']).trim();
  return world;
}

// A PROVEN tip whose target then moves, so merge-first ADMISSION (not the fast path) decides it.
function provenMember(world, branch, files) {
  const tip = makeBranch(world.repo, branch, files, `${branch}: work`);
  recordProofFor(world, tip, `${tip}^`);
  advanceTarget(world, `${branch}-other.txt`, 'moved\n', `main: somebody else landed before ${branch}`);
  return addWorktree(world.repo, path.join(world.dir, `wt-${branch}`), branch);
}

// Production's land-first admission (LAND_FIRST on) runs no combination test pass, so the tip is tested by
// the post-merge VERIFIER, which is exactly the run this case needs in flight. Every `land` this case starts
// (the runner included) gets the same switch.
const LAND_FIRST_ENV = Object.freeze({ LAND_MERGE_FIRST_TESTS: '0' });

async function submitJob(world, wt, args = []) {
  const result = await landAsync(world, wt, ['submit', '--json', ...args], LAND_FIRST_ENV);
  assert.strictEqual(result.code, 0, `${result.out}${result.err}`);
  return payloadOf(result).jobId;
}

function readJob(world, id) {
  return JSON.parse(fs.readFileSync(path.join(world.repo, '.git', 'landing', 'jobs', `${id}.json`), 'utf8'));
}

function runnerLogText(world) {
  const dir = path.join(world.repo, '.git', 'landing', 'logs');
  return fs.readdirSync(dir).filter((name) => name.startsWith('runner-')).map((name) => fs.readFileSync(path.join(dir, name), 'utf8')).join('\n');
}

// Z lands merge-first and its post-merge verifier gate starts and HOLDS; then A's admission reaches its
// refresh entry and blocks there. Returns A's job id.
async function heldAdmission(world) {
  const z = await submitJob(world, provenMember(world, 'zfirst', { 'z.txt': 'z\n' }));
  assert.strictEqual((await waitTerminal(world, z)).state, 'landed');
  await waitUntil(() => (fs.existsSync(sentinelPath(world, 'verify-started')) ? true : null), 60000, 'the verifier gate to start');
  fs.writeFileSync(sentinelPath(world, 'refresh-hold'), '');
  const a = await submitJob(world, provenMember(world, 'aadmitting', { [SOURCE]: 'source-a\n' }));
  await waitUntil(() => (fs.existsSync(sentinelPath(world, 'refresh-started')) ? true : null), 60000, 'A\'s refresh to start');
  return a;
}

describe('a stop during a merge-first admission never parks the runner behind the verifier', () => {
  test('an urgent submit does NOT stop an admission in flight; A lands, then the urgent job, with the verifier gate held', async () => {
    const world = mkPreemptWorld();
    try {
      // B's branch is made FIRST: making it moves main, and a move while A admits would lose A's CAS and
      // send A down the gate-first path (where a preempt still counts) for a reason this case is not about.
      const bWt = provenMember(world, 'burgent', { 'b.txt': 'b\n' });
      const a = await heldAdmission(world);
      const b = await submitJob(world, bWt, ['--priority', 'urgent', '--reason', 'main red fix']);
      const requestAt = Date.parse((readJob(world, a).stopRequest || {}).at || '');
      assert.ok(Number.isFinite(requestAt), 'the urgent submit wrote its preempt onto A');
      // A runner heartbeat (the tick that reads stop requests) has run since the preempt was written ...
      await waitUntil(() => {
        const record = lease.read(path.join(world.repo, '.git', 'landing'));
        return record && Date.parse(record.heartbeatAt) > requestAt ? true : null;
      }, 60000, 'a runner heartbeat after the preempt');
      // ... and A is still admitting: its refresh was not stopped.
      const during = readJob(world, a);
      assert.strictEqual(during.state, 'in_progress', 'the admission keeps running');
      assert.strictEqual(during.preemptions || 0, 0, 'nothing was preempted');

      fs.writeFileSync(sentinelPath(world, 'refresh-release'), '');
      const finalA = await waitTerminal(world, a);
      assert.strictEqual(finalA.state, 'landed', 'A finishes its admission and lands');
      assert.strictEqual(finalA.preemptions || 0, 0);
      const finalB = await waitTerminal(world, b);
      assert.strictEqual(finalB.state, 'landed', 'the urgent job lands right after it');
      assert.ok(!fs.existsSync(sentinelPath(world, 'verify-release')), 'all of it happened with the verifier gate still held');
    } finally {
      fs.writeFileSync(sentinelPath(world, 'refresh-release'), '');
      fs.writeFileSync(sentinelPath(world, 'verify-release'), '');
    }
  });

  test('`land requeue` during a merge-first refresh stops it, requeues A, and the runner keeps draining with the verifier gate held', async () => {
    const world = mkPreemptWorld();
    try {
      const a = await heldAdmission(world);
      const requeued = await landAsync(world, world.repo, ['requeue', a, '--json'], LAND_FIRST_ENV);
      assert.strictEqual(requeued.code, 0, `${requeued.out}${requeued.err}`);
      // The heartbeat stops the refresh; admission-stop puts A back (start refunded) instead of the error
      // reaching the drain loop's exit, which would wait out the held verifier and admit nothing.
      await waitUntil(() => (runnerLogText(world).includes(`admission ${a}: stopped; ${a}->queued`) ? true : null), 60000, 'A to be stopped and requeued by the runner');
      const finalA = await waitTerminal(world, a);
      assert.strictEqual(finalA.state, 'landed', 'A is re-admitted by the SAME draining runner and lands');
      assert.ok(!fs.existsSync(sentinelPath(world, 'verify-release')), 'all of it happened with the verifier gate still held');
    } finally {
      fs.writeFileSync(sentinelPath(world, 'refresh-release'), '');
      fs.writeFileSync(sentinelPath(world, 'verify-release'), '');
    }
  });
});
