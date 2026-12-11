'use strict';

// AN ORDERED CARRIER LIST, A PER-PEER PREFLIGHT, AND A RECORDED (never silent) FALLBACK.
//
// Today `transportFor` picks exactly ONE carrier and throws when it cannot be built; when that carrier
// then refuses a PRE-DISPATCH refusal the catch in `maybeForward` either parks (transient) or fails the
// job for good — one wrong transport strands the work, and there is no second carrier. The fallback adds the
// ordered list beside `transportFor` (which keeps its contract) and walks it, advancing on a
// pre-dispatch refusal and RECORDING the hop, never silently.
//
//  carriers [pool, ssh], pool refuses with a LINK_PRE_DISPATCH_CODES code, `landing.integratorRemote`
//          set ⇒ the job lands `forwarded` via ssh and `forwardHops` names both carriers.
//  the same refusal with `landing.integratorRemote` UNSET ⇒ the job fails with a `nextStep`, and
//  NO ssh was attempted (the no-silent-ssh pin).
//  a POST-dispatch refusal is final: the job is not re-sent over another carrier.
//  a submit whose only carrier cannot serve the peer's link kind fails at submit, synchronously,
//          with the remedy — not asynchronously via a job that reached the queue.
//
// What is REAL: the forward entry (`lib/landing/forward.js#maybeForward`), the ordered resolver
// (`carriersFor`), the pre-dispatch classifier, and the state vocabulary (`lib/landing/queue`). What is
// faked is I/O only: the carriers themselves (`deps.transports`) and the peer's link kind (`deps.linkKind`)
// — nothing here opens a socket, spawns a child, or writes outside the scratch world.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { createWorldRegistry } = require('../tests/helpers/landing-world');
const { sanitizedGitEnv } = require('../../../tools/git-test-env.js');
const forward = require('../lib/landing/forward');
const { loadLandingConfig } = require('../lib/landing/config');
const queue = require('../lib/landing/queue');

const { JOB_STATES, TERMINAL_STATES, HANDED_OFF_STATES } = queue;

const world = createWorldRegistry();

const SESSION = 'deadbeef-8a4d-4e19-b7c2-9d0e1f3a6b58';
const INTEGRATOR_REPO = '/srv/integrator/tools';
// The lane's own refusal code (forward-pool-transport.js) — the pool carrier wears it, the reason rides
// `detail.code` (that is how a two-carrier walk tells "the op never ran" from "the op refused").
const REFUSED_CODE = 'forward_transport_refused';

let repo = '';
let base = '';
let tip = '';
const jobIds = [];

// ---------------------------------------------------------------------------------------------
// Carrier stubs — a recorder that answers, or throws, through the ONE duck-typed seam `send` uses
// ---------------------------------------------------------------------------------------------

/** A `landingError`-shaped refusal: the transport code, with the lane's reason in `detail.code`. */
function refusal(detailCode) {
  const error = new Error(`${detailCode}: refused by the carrier`);
  error.code = REFUSED_CODE;
  error.detail = { code: detailCode, message: error.message };
  return error;
}

/**
 * The POOL carrier's duck type (`probe`/`forwardPacket`): every call is recorded and, when `throwCode`
 * is set, it throws the typed refusal with that `detail.code` (a pre-dispatch code ⇒ the walk advances;
 * a post-dispatch code ⇒ final).
 */
function poolCarrier(throwCode) {
  const calls = [];
  return {
    calls,
    probe: async () => { calls.push('probe'); if (throwCode) throw refusal(throwCode); return { ok: true }; },
    forwardPacket: async () => { calls.push('forwardPacket'); if (throwCode) throw refusal(throwCode); return { status: 0, stdout: '', stderr: '' }; },
  };
}

/** The SSH carrier's duck type (`put`/`exec`): `put` names a remote path, `exec` answers the import. */
function sshCarrier() {
  const calls = [];
  return {
    calls,
    put: async (localPath) => { calls.push(['put', path.basename(localPath)]); return `/remote/${path.basename(localPath)}`; },
    exec: async () => {
      calls.push(['exec']);
      return { status: 0, stdout: `${JSON.stringify({ contract: 1, ok: true, jobId: 'j-remote-ssh' })}\n`, stderr: '' };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The harness — drive the REAL maybeForward, leaving a REAL job on disk
// ---------------------------------------------------------------------------------------------

/**
 * Record a case's human lines WITHOUT diverting them: the writer is a copy, not a sink. `maybeForward`
 * prints with `process.stdout.write`, and the test runner writes its own TAP through the same method —
 * a sink that returns `true` without writing drops the runner's output and the reported count shrinks
 * (tests/landing-forward-topology.test.js:217 records the same finding).
 */
async function quietly(fn) {
  const out = [];
  const err = [];
  const realOut = process.stdout.write;
  const realErr = process.stderr.write;
  process.stdout.write = (chunk, ...rest) => { out.push(String(chunk)); return realOut.call(process.stdout, chunk, ...rest); };
  process.stderr.write = (chunk, ...rest) => { err.push(String(chunk)); return realErr.call(process.stderr, chunk, ...rest); };
  try {
    return { value: await fn(), stdout: out.join(''), stderr: err.join('') };
  } finally {
    process.stdout.write = realOut;
    process.stderr.write = realErr;
  }
}

function readJob(jobId) {
  return JSON.parse(fs.readFileSync(path.join(repo, '.git', 'landing', 'jobs', `${jobId}.json`), 'utf8'));
}

/** A job must be terminal OR handed off — never left runnable on the mirror. */
function assertNothingStranded(job, label) {
  assert.ok(JOB_STATES.includes(job.state), `${label}: ${JSON.stringify(job.state)} is not a canonical state`);
  assert.ok(
    TERMINAL_STATES.includes(job.state) || HANDED_OFF_STATES.includes(job.state),
    `${label}: job ${job.id} is ${JSON.stringify(job.state)} — neither terminal nor handed off`,
  );
}

/**
 * Run ONE case through the REAL forward entry: seed a job, then hand `maybeForward` the injected carriers
 * and link kind. `deps.transports` / `deps.linkKind` are the seams; everything else (the resolver, the
 * walk, the job record) is production code.
 */
async function runCase({ transports, linkKind, integratorRemote = true }) {
  setIntegratorRemote(integratorRemote);
  const job = world.seedJob({ repo }, { branch: 'main', tip, session: SESSION, title: 'fallback' });
  jobIds.push(job.id);
  const ctx = { cwd: repo, top: repo, common: path.join(repo, '.git'), root: path.join(repo, '.git', 'landing') };
  const config = loadLandingConfig(repo);
  const deps = { transports, integratorRepo: INTEGRATOR_REPO, ...(linkKind === undefined ? {} : { linkKind }) };
  let result = null;
  let error = null;
  await quietly(async () => {
    try {
      result = await forward.maybeForward(
        { ctx, config, cwd: repo, job, branch: 'main', tip, session: SESSION, opts: { flags: new Set(), values: {} } },
        deps,
      );
    } catch (caught) {
      error = caught;
    }
  });
  return { result, error, job: readJob(job.id) };
}

/** `landing.integratorRemote` is the DECLARATION that makes ssh a carrier at all. */
function setIntegratorRemote(on) {
  if (on) {
    world.runOk(repo, ['config', 'landing.integratorRemote', 'integrator.example:22']);
    return;
  }
  // `git config --unset-all <key>` exits 5 for a key that is not set at all — which is the state this
  // case is asking for, so it is success here (the harness's `runOk` asserts 0 and would reject it).
  const res = spawnSync('git', ['config', '--unset-all', 'landing.integratorRemote'], { cwd: repo, encoding: 'utf8', env: sanitizedGitEnv() });
  assert.ok(res.status === 0 || res.status === 5, `git config --unset-all failed: ${res.stderr}`);
}

// ---------------------------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------------------------

before(() => {
  repo = world.mkTmp('ctm-forward-fallback-');
  world.initRepo(repo);
  fs.writeFileSync(path.join(repo, 'count.txt'), 'base\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.worktrees/\n');
  fs.writeFileSync(path.join(repo, '.ctm.json'), `${JSON.stringify({
    landing: {
      target: 'main',
      mode: 'serial',
      guard: false,
      // Names ANOTHER box as integrator, so this clone is a MIRROR — the only role that forwards.
      integrator: 'box-a',
      gates: [{ name: 'stub', run: 'true', timeoutSeconds: 60 }],
      regenerate: [],
    },
  }, null, 2)}\n`);
  world.runOk(repo, ['add', '-A']);
  world.runOk(repo, ['commit', '-qm', 'base']);
  world.runOk(repo, ['config', 'landing.boxId', 'box-b']);
  // The pool carrier is DECLARED here (the box-local mapping to the integrator's member + checkout);
  // `landing.integratorRemote` is flipped per case below.
  world.runOk(repo, ['config', 'landing.transport', 'pool']);
  world.runOk(repo, ['config', 'landing.integratorMachine', 'member-box-a']);
  world.runOk(repo, ['config', 'landing.integratorRepo', INTEGRATOR_REPO]);
  base = world.runOk(repo, ['rev-parse', 'HEAD']).trim();
  world.runOk(repo, ['update-ref', 'refs/remotes/origin/main', base]);
  tip = world.commitFile(repo, 'feat.txt', 'feat\n', 'feat: add feat.txt');
});

after(async () => {
  // `buildPacket` writes the bundle + packet into os.tmpdir() under `land-forward-<jobId>.*`.
  for (const jobId of jobIds) {
    for (const name of [`land-forward-${jobId}.bundle`, `land-forward-${jobId}.json`]) {
      fs.rmSync(path.join(os.tmpdir(), name), { force: true });
    }
  }
  require('../lib/trusted-repos')._reset();
  await world.cleanup();
});

// ---------------------------------------------------------------------------------------------
// A pre-dispatch refusal advances to ssh, and the hop is recorded
// ---------------------------------------------------------------------------------------------

describe('carriers [pool, ssh]: pool refuses pre-dispatch, ssh carries it', () => {
  test('the job lands `forwarded` via ssh and `forwardHops` names both carriers', async () => {
    const pool = poolCarrier('hub_bridge_not_on_reach'); // in LINK_PRE_DISPATCH_CODES
    const ssh = sshCarrier();
    const { result, error, job } = await runCase({ transports: { pool, ssh } });
    assert.equal(error, null, `the fallback must carry the work, got ${error && error.code}: ${error && error.message}`);
    assert.equal(result, 0, 'the CLI-facing entry reports success');
    assert.equal(job.state, 'forwarded', 'the job is handed off to the integrator');
    assert.equal(job.forwarded && job.forwarded.integratorJobId, 'j-remote-ssh', 'it went over the ssh carrier');
    // BOTH carriers appear, the refused one with its reason and the used one marked used.
    assert.deepEqual(job.forwardHops, [
      { carrier: 'pool', refused: { code: REFUSED_CODE, detailCode: 'hub_bridge_not_on_reach' } },
      { carrier: 'ssh', used: true },
    ]);
    assert.equal(pool.calls.length, 1, 'the pool carrier was tried exactly once');
    assert.ok(ssh.calls.length >= 1, 'the ssh carrier actually ran');
    assertNothingStranded(job, 'pre-dispatch fallback over ssh');
  });

  test('the resolver lists [pool, ssh] in that order when both are declared', () => {
    setIntegratorRemote(true);
    const names = forward.carriersFor(repo, {}).map((carrier) => carrier.name);
    assert.deepEqual(names, ['pool', 'ssh'], 'the declared order is pool then ssh');
  });
});

// ---------------------------------------------------------------------------------------------
// Unset landing.integratorRemote: the job fails with a remedy, and ssh is NEVER attempted
// ---------------------------------------------------------------------------------------------

describe('no `landing.integratorRemote`: no silent ssh', () => {
  test('the same refusal fails the job with a nextStep, and the ssh carrier is never reached', async () => {
    const pool = poolCarrier('hub_bridge_not_on_reach');
    const ssh = sshCarrier();
    const { error, job } = await runCase({ transports: { pool, ssh }, integratorRemote: false });
    assert.ok(error, 'the forward is refused, not silently landed');
    assert.equal(error.detail && error.detail.code, 'hub_bridge_not_on_reach');
    // The terminal verdict names its repair (the ONE remedies table renders it).
    assert.ok(job.error && job.error.nextStep, 'the job carries a nextStep');
    assert.ok(Array.isArray(job.error.nextStep.commands) && job.error.nextStep.commands.length > 0, 'the remedy is non-empty');
    assert.equal(job.state, 'failed', 'the job is finished failed, not left runnable');
    assert.equal(job.reason, 'forward_failed');
    // The pin: with `landing.integratorRemote` unset, ssh is NOT a carrier at all — the injected ssh
    // transport is never constructed into the walk, so it is never called.
    assert.equal(ssh.calls.length, 0, 'ssh was never attempted (no silent fall back to ssh)');
    assert.equal(forward.carriersFor(repo, { transports: { pool, ssh } }).some((carrier) => carrier.name === 'ssh'), false, 'ssh is not in the carrier list without landing.integratorRemote');
    assertNothingStranded(job, 'refused with no ssh carrier');
  });
});

// ---------------------------------------------------------------------------------------------
// A POST-dispatch refusal is final; the packet is not re-sent over another carrier
// ---------------------------------------------------------------------------------------------

describe('a post-dispatch refusal is final', () => {
  test("a `not_integrator` refusal (the op RAN) does not advance to ssh", async () => {
    const pool = poolCarrier('not_integrator'); // NOT in LINK_PRE_DISPATCH_CODES
    const ssh = sshCarrier();
    const { error, job } = await runCase({ transports: { pool, ssh } });
    assert.ok(error, 'the refusal is final, so the entry throws');
    assert.equal(error.code, REFUSED_CODE);
    assert.equal(error.detail && error.detail.code, 'not_integrator');
    // The classifier is the existing set, reused — a post-dispatch code is not in it.
    assert.equal(forward.isPreDispatchRefusal(error), false, 'not_integrator is POST-dispatch');
    assert.equal(ssh.calls.length, 0, 'the packet is never re-sent over another carrier');
    assert.equal(job.state, 'failed');
    assert.equal(job.forwardHops, undefined, 'no hop was recorded — the walk did not advance');
    assertNothingStranded(job, 'post-dispatch refusal');
  });
});

// ---------------------------------------------------------------------------------------------
// A submit whose ONLY carrier cannot serve the peer's link kind fails at submit, with the remedy
// ---------------------------------------------------------------------------------------------

describe('the per-(transport × link kind) preflight fails at submit', () => {
  test("only a pool carrier + a session-plane peer ⇒ synchronous failure with the remedy", async () => {
    const pool = poolCarrier(null);
    const { error, job } = await runCase({ transports: { pool }, linkKind: 'grant', integratorRemote: false });
    assert.ok(error, 'the submit fails synchronously');
    assert.equal(error.code, REFUSED_CODE);
    assert.equal(error.detail && error.detail.code, 'hub_bridge_not_on_reach', 'the wrong-plane refusal names the reach leg');
    assert.equal(error.detail.linkKind, 'grant');
    assert.ok(error.detail.nextStep, 'the failure carries the remedy');
    assert.ok(error.detail.nextStep.commands.length > 0, 'the remedy names at least one command');
    // Readiness is per (transport × link kind), so the carrier is EXCLUDED before use — it never ran.
    assert.equal(pool.calls.length, 0, 'the carrier that cannot serve this link kind is never attempted');
    // The job is finished failed SYNCHRONOUSLY — never parked, never left runnable.
    assert.equal(job.state, 'failed');
    assert.equal(job.reason, 'forward_failed');
    assert.equal(job.forwardPending, undefined, 'the job is not parked for replay');
    assert.ok(job.error && job.error.nextStep, 'the job carries the remedy too');
    assertNothingStranded(job, 'only carrier cannot serve this link kind');
  });

  test('the resolver excludes a pool carrier a session-plane peer cannot ride', () => {
    setIntegratorRemote(false);
    const carriers = forward.carriersFor(repo, { transports: { pool: poolCarrier(null) } });
    assert.equal(carriers.length, 1);
    assert.equal(carriers[0].name, 'pool');
    assert.equal(carriers[0].canCarry({ linkKind: 'grant' }), false, 'a session-plane reach leg is not pool-carriable');
    assert.equal(carriers[0].canCarry({ linkKind: 'pool' }), true, 'the pool uplink IS pool-carriable');
    assert.equal(carriers[0].canCarry({}), true, 'an absent/unknown link kind is carried');
  });
});
