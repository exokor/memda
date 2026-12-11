'use strict';
// Acceptance:
// THE META-TEST of the whole design — the incident's exact shape, with no trust file anywhere.
//
// The incident: every forward was refused `hub_grant_required`, because a
// forward rode the general-purpose relays (`fs.put` + `exec`), which are tier `exec` and therefore
// need a user grant on the box that receives them. The fix is a PURPOSE-SCOPED op, `landing.forward`
// (tier `none`), whose handler authorizes on facts the receiver owns. This file proves the claim end
// to end rather than by inspection:
//
//   1. TWO in-process bridges, and NO `hub-bridge-trust.json` on the machine — the mirror's transport
//      and the integrator's dispatcher are both the REAL modules (lib/landing/forward-pool-transport.js
//      and lib/hub-bridge.js + lib/hub-bridge-ops.js + lib/hub-bridge-access.js), with only the data
//      dir and the clock injected. Nothing is stubbed: the op runs a REAL `land import` against a REAL
//      integrator checkout, so the job that appears on the integrator is the one this box's queue
//      holds, carrying the actor the relay proved.
//   2. The forward travels as `op: 'landing.forward'` over the same `hub-bridge-request` frame the
//      hub-bridge lane uses, and lands.
//   3. An `exec` op in the SAME fixture is still refused `hub_grant_required` — so the trust model
//      itself is unchanged, and the exemption is exactly one narrow op rather than a hole.
//   4. No trust file exists before or after, and no grant row was created: the allow path writes none.
//
// The mirror is a separate clone so the bundle, the proofs and the ref-path segments are real; the
// `from` value and the machine id are invented fixtures.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { trustEnv, trustRepos } = require('../tests/helpers/landing-world');
const trustedRepos = require('../lib/trusted-repos');
const access = require('../lib/hub-bridge-access');
const hubBridge = require('../lib/hub-bridge');
const hubBridgeOps = require('../lib/hub-bridge-ops');
const forward = require('../lib/landing/forward');
const { gatesHash, loadLandingConfig } = require('../lib/landing/config');
const proof = require('../lib/landing/proof');
const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');
const { createPoolTransport } = require('../lib/landing/forward-pool-transport');

// The CLI the op derives on the integrator, and its project directory (never spelled: the OSS export
// moves the project, and `importArgv` is the one place both the transport and the op read it from).
const LAND = require.resolve('../bin/land.js');
const CTM_DIR = path.dirname(path.dirname(LAND));

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Landing Forward No-Trust Test',
  GIT_AUTHOR_EMAIL: 'landing-forward-no-trust@example.com',
  GIT_COMMITTER_NAME: 'Landing Forward No-Trust Test',
  GIT_COMMITTER_EMAIL: 'landing-forward-no-trust@example.com',
};

// The verified caller the relay route hands the op: the LINK's machine identity (never a body field),
// and the CTM session on that machine — the uuid shape the receiver accepts.
const MIRROR_MACHINE = 'ctm-mirror-box-4200';
const MIRROR_NAME = 'Mirror Laptop';
const MIRROR_SESSION = 'deadbeef-2b31-4d58-8a90-3f4c1d7e2b06';

const tmpDirs = [];
let dataDir = '';
let savedEnv = {};

before(() => {
  // The two variables the op's `land import` CHILD reads are replaced here and restored in
  // `after()` — the child is spawned by this process, so it inherits this process's env, and the
  // trust fixture's loopback CTM is what lets a scratch repo's committed `.ctm.json` load.
  savedEnv = { INVOCATION_ID: process.env.INVOCATION_ID, CTM_API_BASE_URL: process.env.CTM_API_BASE_URL, CTM_TOKEN: process.env.CTM_TOKEN, CTM_SESSION_ID: process.env.CTM_SESSION_ID, CTM_TEST_PARENT_WATCHDOG_MS: process.env.CTM_TEST_PARENT_WATCHDOG_MS };
  delete process.env.INVOCATION_ID; // a runner must never ask the HOST's user manager for a unit
  delete process.env.CTM_SESSION_ID;
  const trust = trustEnv();
  process.env.CTM_API_BASE_URL = trust.CTM_API_BASE_URL;
  process.env.CTM_TOKEN = trust.CTM_TOKEN || '';
  process.env.CTM_TEST_PARENT_WATCHDOG_MS = '3600000';

  dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'landing-forward-no-trust-data-')));
  tmpDirs.push(dataDir);
  // The integrator's own CTM, in process: the real dispatcher, the real access decider and the real
  // op registry. `dataDir` is injected so the op's inbox is the scratch one.
  access._resetForTests();
  access.configure({ dataDir, now: () => Date.now() });
  hubBridge._resetForTests();
  hubBridge.configure({
    selfIdentity: () => ({ instanceId: 'hub-instance-integrator', displayName: 'Integrator Laptop' }),
    getMirrorSessionMachine: (id) => (id === MIRROR_SESSION ? { machineInstanceId: MIRROR_MACHINE, machineName: MIRROR_NAME } : null),
    now: () => Date.now(),
    decide: (request) => access.decide(request),
    audit: (entry) => access.audit(entry),
  });
  hubBridgeOps.registerHostOps(hubBridge, { dataDir: () => dataDir });
});

after(async () => {
  await access.flushAudit();
  hubBridge._resetForTests();
  access._resetForTests();
  trustedRepos._reset();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  tmpDirs.length = 0;
});

function gitEnv(extra) {
  return {
    ...sanitizedGitEnv({ ...process.env, ...IDENTITY }),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    ...(extra || {}),
  };
}

function runGit(cwd, args) {
  // The env goes through tools/git-test-env.js's sanitizedGitEnv() IN the call expression (the
  // git-spawn rule): a scratch world must never inherit an ambient GIT_DIR/GIT_WORK_TREE from the
  // test host (a leaked git dir), and the rule reads the call site, not the helper.
  const res = spawnSync('git', args, { cwd, env: sanitizedGitEnv(gitEnv()), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed in ${cwd}: ${res.stderr}`);
  return res.stdout;
}

function write(dir, rel, content) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function commit(dir, message) {
  runGit(dir, ['add', '-A']);
  runGit(dir, ['commit', '-qm', message]);
  return runGit(dir, ['rev-parse', 'HEAD']).trim();
}

function lastJson(stdout) {
  const lines = String(stdout || '').split('\n').map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].startsWith('{')) continue;
    try {
      return JSON.parse(lines[index]);
    } catch (error) {
      /* expected: a progress line on the same stream — keep looking for the payload */
    }
  }
  return null;
}

/** A bare origin, the integrator clone A (`box-a`) and the mirror clone B (`box-b`). */
function mkWorld() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'landing-forward-no-trust-')));
  tmpDirs.push(dir);
  trustRepos(dir);
  const origin = path.join(dir, 'origin.git');
  runGit(dir, ['init', '-q', '--bare', '-b', 'main', origin]);

  const seed = path.join(dir, 'seed');
  runGit(dir, ['init', '-q', '-b', 'main', seed]);
  runGit(seed, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runGit(seed, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  write(seed, '.ctm.json', `${JSON.stringify({ landing: { target: 'main', gates: [{ name: 'stub', run: 'true', timeoutSeconds: 60 }], integrator: 'box-a' } }, null, 2)}\n`);
  write(seed, 'src/base.txt', 'base\n');
  commit(seed, 'base');
  runGit(seed, ['remote', 'add', 'origin', origin]);
  runGit(seed, ['push', '-q', 'origin', 'main']);
  const base = runGit(seed, ['rev-parse', 'main']).trim();

  const clone = (name, boxId) => {
    const target = path.join(dir, name);
    runGit(dir, ['clone', '-q', origin, target]);
    runGit(target, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
    runGit(target, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
    runGit(target, ['config', 'landing.boxId', boxId]);
    return target;
  };
  const A = clone('A', 'box-a');
  const B = clone('B', 'box-b');
  // The CLI the op runs on the integrator, at exactly the path both halves derive.
  const cli = forward.importArgv(A, 'bundle', 'proofs.json', 'box-b', null)[1];
  const cliRel = path.relative(A, cli);
  assert.ok(!cliRel.startsWith('..'), `the derived CLI path ${cli} must live under the integrator repo ${A}`);
  fs.mkdirSync(path.dirname(path.join(A, cliRel)), { recursive: true });
  try { fs.unlinkSync(path.join(A, cliRel)); } catch (error) { /* expected: nothing there yet */ }
  fs.symlinkSync(LAND, path.join(A, cliRel));
  return { dir, origin, A, B, base };
}

/** A branch in `repo` that changes `file`, committed on top of main, leaving main checked out. */
function branchWith(repo, name, file, content) {
  runGit(repo, ['checkout', '-q', '-b', name, 'main']);
  write(repo, file, content);
  const tip = commit(repo, `${name} touches ${file}`);
  runGit(repo, ['checkout', '-q', 'main']);
  return tip;
}

function recordProofFor(repo, commitSha, hash) {
  const key = proof.commitProofKey(repo, commitSha);
  assert.ok(key, `no proof key for ${commitSha}`);
  proof.recordProof(state.landingDir(repo), {
    tree: key.tree, planBaseTree: key.planBaseTree, gatesHash: hash, verdict: 'PASS', source: 'commit', commit: commitSha, seconds: 3, at: new Date().toISOString(),
  });
}

/**
 * The mirror's CTM leg: ONE `hub-bridge-request` frame into the integrator's real dispatcher, and its
 * single response mapped back to the `{ok, result | error}` envelope the pool transport's client
 * resolves (lib/api/hub-bridge.js `handleCall` does exactly this over HTTP).
 */
async function callIntegrator(request) {
  const frames = [];
  await hubBridge.handleRequest(link(), {
    type: 'hub-bridge-request',
    v: hubBridge.BRIDGE_VERSION,
    rid: `rid-${crypto.randomUUID()}`,
    callerSessionId: request.callerSessionId,
    op: request.op,
    args: request.args,
    deadlineMs: request.deadlineMs,
  }, (frame) => frames.push(frame));
  assert.strictEqual(frames.length, 1, 'exactly one response per rid');
  const frame = frames[0];
  if (frame.ok !== true) return { ok: false, error: frame.error };
  return { ok: true, result: frame.result };
}

function link() {
  return { machineInstanceId: MIRROR_MACHINE, machineName: MIRROR_NAME, kind: 'control' };
}

/**
 * Re-answer the trust fixture AFTER the world exists. The op's `land import` child is spawned by THIS
 * process (not by the test), so no fresh `trustEnv()` call happens on its behalf: without this, the
 * loopback CTM would still list the scratch roots of the PREVIOUS test only, and a repo whose config
 * carries `landing.gates[].run` would be refused `repo_not_trusted`.
 */
function refreshTrust() {
  const trust = trustEnv();
  process.env.CTM_API_BASE_URL = trust.CTM_API_BASE_URL;
  process.env.CTM_TOKEN = trust.CTM_TOKEN || '';
}

test('with NO trust file, a mirror\'s forward reaches `land import` on the integrator', async () => {
  const world = mkWorld();
  refreshTrust();
  const configB = loadLandingConfig(world.B);
  const hash = gatesHash(configB.gates);
  const tip = branchWith(world.B, 'work', 'src/work.txt', 'work\n');
  recordProofFor(world.B, tip, hash);
  const base = runGit(world.B, ['rev-parse', 'refs/remotes/origin/main']).trim();
  const jobId = queue.newJobId();
  const packet = forward.buildPacket(world.B, configB, { jobId, base, tip, branch: 'work', session: MIRROR_SESSION, boxId: 'box-b' });

  // The fixture is the incident's: no trust file on the machine, before anything runs.
  const trustFile = path.join(dataDir, access.TRUST_FILE);
  assert.strictEqual(fs.existsSync(trustFile), false, 'the fixture starts with NO trust file');

  const transport = createPoolTransport({ machine: MIRROR_MACHINE, callerSessionId: MIRROR_SESSION, callBridge: callIntegrator });

  // The probe is the read that proves the integrator knows the op, and it writes nothing.
  assert.deepStrictEqual(await transport.probe({ repo: world.A }), { ok: true, opVersion: 1, role: 'integrator', boxId: 'box-a', integrator: 'box-a' });
  assert.strictEqual(fs.existsSync(path.join(dataDir, 'landing-inbox')), false, 'a probe writes nothing');

  // The forward itself: chunk…commit for both files, then the import — all as the ONE op.
  const result = await transport.forwardPacket({
    bundlePath: packet.bundlePath, packetPath: packet.packetPath, repo: world.A, from: 'box-b', jobId, session: MIRROR_SESSION,
  });
  assert.strictEqual(result.status, 0, `the forward failed: ${result.stdout}${result.stderr}`);
  const payload = lastJson(result.stdout);
  assert.ok(payload, `no payload from the import: ${result.stdout}`);
  assert.strictEqual(payload.ok, true, `the import refused: ${result.stdout}${result.stderr}`);

  // The job is on the integrator, carrying the actor the RELAY proved (never an args field).
  const remote = queue.readJob(state.landingDir(world.A), payload.jobId);
  assert.ok(remote, `no job ${payload.jobId} on the integrator`);
  assert.strictEqual(remote.forwarded.from, 'box-b');
  assert.strictEqual(remote.forwarded.session, MIRROR_SESSION);
  assert.strictEqual(remote.forwarded.originalJobId, jobId);
  assert.strictEqual(remote.forwarded.byMachine, MIRROR_MACHINE, 'the verified link identity, not a body field');
  assert.strictEqual(remote.tip, tip);
  assert.strictEqual(runGit(world.A, ['rev-parse', `refs/landing/inbox/box-b/${jobId}`]).trim(), tip, 'the bundle really arrived');
  // A successful import consumed the packet, so its inbox directory is gone.
  assert.strictEqual(fs.existsSync(path.join(dataDir, 'landing-inbox', 'box-b', jobId)), false);

  // Anti-goal: the allow path wrote NO trust file and NO grant row.
  assert.strictEqual(fs.existsSync(trustFile), false, 'a forward never writes a trust file');
  assert.deepStrictEqual(access.listGrants(), [], 'and it creates no grant row');
  assert.deepStrictEqual(access.listPending(MIRROR_MACHINE), [], 'and no pending approval');
});

test('an `exec` op in the SAME fixture is still refused `hub_grant_required`', async () => {
  // The trust model is unchanged: the purpose-scoped op is an exemption for ONE narrow act, not a
  // general bypass. Same bridge, same (absent) trust file, same authenticated caller.
  const refused = await callIntegrator({ callerSessionId: MIRROR_SESSION, op: 'exec', args: { command: 'hostname' }, machine: MIRROR_MACHINE, deadlineMs: 5000 });
  assert.strictEqual(refused.ok, false);
  assert.strictEqual(refused.error.code, 'hub_grant_required');
  assert.strictEqual(refused.error.tier, 'exec');
  assert.strictEqual(fs.existsSync(path.join(dataDir, access.TRUST_FILE)), false, 'still no trust file');
  // …while the op the mirror actually needs is served, tier 'none', with no grant of any kind.
  assert.strictEqual(hubBridge.listOps().includes('landing.forward'), true);
  // The refusal is ALSO the pending row the approval UI shows — the exec path still asks the OWNER,
  // exactly as it did before this change; only the forward stopped asking (test 1: no pending row).
  const pending = access.listPending(MIRROR_MACHINE);
  assert.strictEqual(pending.length, 1, JSON.stringify(pending));
  assert.strictEqual(pending[0].op, 'exec');
  assert.strictEqual(pending[0].tier, 'exec');
  assert.strictEqual(pending[0].callerSessionId, MIRROR_SESSION);
});

test('with NO trust file, the mirror READS its forwarded job back through the same op', async () => {
  // The read half of the same flow: a mirror follows the job it forwarded (`land wait`, the
  // rewake watcher) — a read that used to ride `exec` and therefore needed the same grant. It now rides
  // the purpose-scoped op's own `inspect` stage, which runs `land inspect <jobId> --repo <repo>` on the
  // integrator. Nothing here is stubbed but the data dir and the clock, and no trust file exists.
  const world = mkWorld();
  refreshTrust();
  const configB = loadLandingConfig(world.B);
  const hash = gatesHash(configB.gates);
  const tip = branchWith(world.B, 'work2', 'src/work2.txt', 'work2\n');
  recordProofFor(world.B, tip, hash);
  const base = runGit(world.B, ['rev-parse', 'refs/remotes/origin/main']).trim();
  const jobId = queue.newJobId();
  const packet = forward.buildPacket(world.B, configB, { jobId, base, tip, branch: 'work2', session: MIRROR_SESSION, boxId: 'box-b' });
  const transport = createPoolTransport({ machine: MIRROR_MACHINE, callerSessionId: MIRROR_SESSION, callBridge: callIntegrator });
  const trustFile = path.join(dataDir, access.TRUST_FILE);
  assert.strictEqual(fs.existsSync(trustFile), false, 'the fixture starts with NO trust file');
  assert.strictEqual(transport.exec, undefined, 'the pool carrier has no exec: the read must ride the op');

  const forwarded = await transport.forwardPacket({
    bundlePath: packet.bundlePath, packetPath: packet.packetPath, repo: world.A, from: 'box-b', jobId, session: MIRROR_SESSION,
  });
  assert.strictEqual(forwarded.status, 0, `the forward failed: ${forwarded.stdout}${forwarded.stderr}`);
  const integratorJobId = lastJson(forwarded.stdout).jobId;

  // 1. The REAL forwarded job is readable through the op — `land inspect` prints the job this box holds.
  const read = await transport.inspect({ repo: world.A, jobId: integratorJobId });
  assert.strictEqual(read.status, 0, `the read failed: ${read.stdout}${read.stderr}`);
  const readPayload = lastJson(read.stdout);
  assert.ok(readPayload && readPayload.job, `no job payload from the read: ${read.stdout}`);
  assert.strictEqual(readPayload.job.id, integratorJobId);
  assert.strictEqual(typeof readPayload.job.state, 'string');
  assert.strictEqual(readPayload.job.forwarded.byMachine, MIRROR_MACHINE, 'the read sees the actor the relay proved');

  // 2. The write-back path end to end: a mirror job in state `forwarded`, one poll through the op, and
  // the integrator's own answer written onto the local record. The integrator job it names is written
  // into A's landing root and never queued, so the state it answers with cannot move under the test.
  const integratorRoot = state.landingDir(world.A);
  const parkedId = 'job-integrator-parked-1';
  fs.mkdirSync(path.join(integratorRoot, 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(integratorRoot, 'jobs', `${parkedId}.json`), JSON.stringify({
    contract: 1, id: parkedId, state: 'queued', branch: 'work2', reason: null, tip,
  }));
  const mirrorRoot = state.landingDir(world.B);
  const mirrorJobId = 'job-mirror-read-1';
  fs.mkdirSync(path.join(mirrorRoot, 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(mirrorRoot, 'jobs', `${mirrorJobId}.json`), JSON.stringify({
    contract: 1,
    id: mirrorJobId,
    state: 'forwarded',
    branch: 'work2',
    reason: null,
    forwarded: { integrator: 'box-a', integratorJobId: parkedId, base: tip, at: new Date().toISOString(), proofs: 0 },
  }));
  const synced = await forward.syncForwardedOnce(
    { cwd: world.B, root: mirrorRoot, top: world.B, common: path.join(world.B, '.git'), landing: mirrorRoot },
    mirrorJobId,
    { transport, integratorRepo: world.A },
  );
  assert.deepStrictEqual(synced, { terminal: false, remote: { contract: 1, id: parkedId, state: 'queued', branch: 'work2', reason: null, tip } });
  assert.strictEqual(queue.readJob(mirrorRoot, mirrorJobId).state, 'forwarded', 'a still-queued job is not a verdict');

  // Anti-goal, for the READ: no trust file and no grant row came out of it either.
  assert.strictEqual(fs.existsSync(trustFile), false, 'the read-back writes no trust file');
  assert.deepStrictEqual(access.listGrants(), [], 'and no grant row');
});
