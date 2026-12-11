'use strict';

// The ROUTE GUARD a
// landing forward on an OUTBOUND-ONLY pool member must pass before it dispatches, and the live failure
// it removes — the submit where the mirror's uplink to its coordinator was
// not yet linked, the ONLY connected hub on the local CTM was a pool MESH peer, and the integrator
// refused the peer-relayed frame (`forward_transport_refused: relay_actor_untrusted`).
//
// WHAT IS REAL here and what is faked:
//   * REAL — the forward ENTRY (`lib/landing/forward.js#maybeForward`), the packet build, the carrier
//     walk (`sendOverCarriers`), the transient/permanent classifier (`isTransientForwardError`), the
//     park/replay path (`parkForward` / `replayAllPendingForwards`), the pool carrier
//     (`forward-pool-transport.js#createPoolTransport`) and the guard it awaits
//     (`forward-uplink-route.js`).
//   * FAKED — STATE only: the link facts (an injected `linkState`), the clock and the sleeper (so no
//     case sleeps for real), and the far end (`callBridge` is a counted stand-in for the local CTM's
//     `POST /api/hub-bridge/call`, which is the ONE boundary the guard must sit in front of). The peer
//     carrier (`deps.transports.peer`) is a tripwire: it records any call and fails the case if reached.
//
// The lane is walked with `deps.carriers = ['pool','peer']`, so the peer carrier is genuinely WALKABLE
// and the only thing that can keep the frame off it is the guard's refusal being POST-dispatch (a
// `forward_link_down` is not in `LINK_PRE_DISPATCH_CODES`, so `sendOverCarriers` stops at the pool
// carrier instead of falling through) — the exact property the fix depends on.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createWorldRegistry } = require('./helpers/landing-world');
const forward = require('../lib/landing/forward');
const pool = require('../lib/landing/forward-pool-transport');
const route = require('../lib/landing/forward-uplink-route');
const { loadLandingConfig } = require('../lib/landing/config');
const queue = require('../lib/landing/queue');

const world = createWorldRegistry();

const SESSION = 'a1b2c3d4-1111-4222-8333-444455556666';
const INTEGRATOR = 'box-a';
const INTEGRATOR_REPO = '/srv/integrator/tools';
// Every packet this file builds lands in os.tmpdir() under these names (`buildPacket`); removed in
// `after()` the same way the topology matrix removes its own.
const jobIds = [];

// ---------------------------------------------------------------------------------------------
// The injected LANE: a scripted clock, a scripted link state, a counted far end, a peer tripwire
// ---------------------------------------------------------------------------------------------

/**
 * One case's lane. `state.inForce` / `state.linked` are the two facts a `linkState()` reader answers;
 * `linkedAt` (a fake-clock offset from `t0`) turns the link on once the fake clock reaches it, so
 * "the uplink links 3 s later" is deterministic and takes no real time. The clock advances ONLY in the
 * injected `sleep`, so every case finishes in the time its assertions take.
 */
function makeLane({ t0 = 1_000_000, state = { inForce: true, linked: false }, linkedAt = null } = {}) {
  const events = [];
  const sleeps = [];
  const calls = [];
  const peerCalls = [];
  let t = t0;
  let reads = 0;
  const now = () => t;
  const sleep = async (ms) => { sleeps.push(ms); events.push({ kind: 'sleep', ms, at: t - t0 }); t += ms; };
  const linkState = async () => {
    reads += 1;
    const linked = linkedAt === null ? state.linked === true : t - t0 >= linkedAt;
    events.push({ kind: 'link', at: t - t0, inForce: state.inForce === true, linked });
    return { inForce: state.inForce === true, linked };
  };
  const callBridge = async (request) => {
    calls.push(request);
    events.push({ kind: 'call', op: request.op, stage: request.args && request.args.stage });
    const args = request.args || {};
    if (args.stage === 'chunk') return { ok: true, result: { ok: true, received: Number(args.offset) || 0 } };
    if (args.stage === 'commit') return { ok: true, result: { ok: true, path: `/inbox/${args.file}`, bytes: Number(args.size) || 0, sha256: args.sha256 } };
    if (args.stage === 'import') return { ok: true, result: { status: 0, stdout: `${JSON.stringify({ contract: 1, ok: true, jobId: 'j-remote-1' })}\n`, stderr: '' } };
    if (args.stage === 'probe') return { ok: true, result: { ok: true, op_version: 1, role: 'integrator', boxId: INTEGRATOR, integrator: INTEGRATOR } };
    throw new Error(`this case sent an unexpected stage: ${JSON.stringify(args.stage)}`);
  };
  // The peer carrier: a tripwire, never a fixture. Reaching it is the defect this file exists to
  // prevent, so it records the call and then throws.
  const peer = {
    carrier: 'peer',
    put: async (localPath) => { peerCalls.push({ op: 'put', localPath }); throw new Error('the peer carrier must never carry an outbound-only member\'s forward'); },
    exec: async (argv) => { peerCalls.push({ op: 'exec', argv }); throw new Error('the peer carrier must never carry an outbound-only member\'s forward'); },
  };
  return {
    events, sleeps, calls, peerCalls, peer, now, sleep, linkState, callBridge, state,
    elapsed: () => t - t0,
    reads: () => reads,
    stages: () => calls.map((request) => request.args && request.args.stage),
  };
}

/** Record a case's human lines WITHOUT diverting them (a sink would swallow the runner's own TAP). */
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

// ---------------------------------------------------------------------------------------------
// The scratch mirror (one per case, so a parked job can never be swept by another case's replay)
// ---------------------------------------------------------------------------------------------

/**
 * A MIRROR clone: `landing.integrator = box-a` (so `maybeForward` forwards), `landing.boxId = box-b`,
 * a `main` tip one commit ahead of the recorded origin, and the stub gate the topology matrix uses.
 */
function mkMirror() {
  const dir = world.mkTmp('ctm-forward-uplink-');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  world.initRepo(repo);
  fs.writeFileSync(path.join(repo, 'count.txt'), 'base\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.worktrees/\n');
  fs.writeFileSync(path.join(repo, '.ctm.json'), `${JSON.stringify({
    landing: {
      target: 'main',
      mode: 'serial',
      guard: false,
      integrator: INTEGRATOR,
      gates: [{ name: 'stub', run: 'true', timeoutSeconds: 60 }],
      regenerate: [],
    },
  }, null, 2)}\n`);
  world.runOk(repo, ['add', '-A']);
  world.runOk(repo, ['commit', '-qm', 'base']);
  world.runOk(repo, ['config', 'landing.boxId', 'box-b']);
  const base = world.runOk(repo, ['rev-parse', 'HEAD']).trim();
  // The mirror's view of the target it forwards against (`forward.js#originTip`).
  world.runOk(repo, ['update-ref', 'refs/remotes/origin/main', base]);
  const tip = world.commitFile(repo, 'feat.txt', 'feat\n', 'feat: add feat.txt');
  return { dir, repo, base, tip, ctx: { cwd: repo, top: repo, common: path.join(repo, '.git'), root: path.join(repo, '.git', 'landing') } };
}

function readJob(mirror, id) {
  return JSON.parse(fs.readFileSync(path.join(mirror.ctx.root, 'jobs', `${id}.json`), 'utf8'));
}

/**
 * Drive the REAL `maybeForward` with a pool transport built over the case's lane, on a carrier list
 * where the PEER carrier is the next candidate (`['pool','peer']`) — so "never via a peer" is a
 * property of the guard, not of the carrier list.
 */
async function runCase(mirror, lane, { linkState } = {}) {
  const job = world.seedJob({ repo: mirror.repo }, { branch: 'main', tip: mirror.tip, session: SESSION, title: 'uplink-route case' });
  jobIds.push(job.id);
  const transport = pool.createPoolTransport({
    machine: INTEGRATOR,
    callerSessionId: SESSION,
    callBridge: lane.callBridge,
    linkState: linkState === undefined ? lane.linkState : linkState,
    now: lane.now,
    sleep: lane.sleep,
  });
  const config = loadLandingConfig(mirror.repo);
  let result = null;
  let error = null;
  const { stdout, stderr } = await quietly(async () => {
    try {
      result = await forward.maybeForward(
        { ctx: mirror.ctx, config, cwd: mirror.repo, job, branch: 'main', tip: mirror.tip, session: SESSION, opts: { flags: new Set(), values: {} } },
        { transport, integratorRepo: INTEGRATOR_REPO, carriers: ['pool', 'peer'], transports: { peer: lane.peer } },
      );
    } catch (caught) {
      error = caught;
    }
  });
  return { job: readJob(mirror, job.id), jobId: job.id, result, error, stdout, stderr, transport };
}

// ---------------------------------------------------------------------------------------------
// The leaf guard itself: injected link state + fake clock, no real sleep
// ---------------------------------------------------------------------------------------------

describe('the uplink route guard is a leaf that waits on an injected clock', () => {
  test('the constants the lane and the queue agree on', () => {
    assert.equal(route.FORWARD_LINK_DOWN_CODE, 'forward_link_down');
    assert.equal(route.UPLINK_WAIT_MS, 30 * 1000, 'the bounded wait is 30 s');
    assert.equal(route.UPLINK_POLL_MS, 1000, 'the poll is 1 s');
  });

  test('a box that is NOT outbound-only passes through (one read, no wait, no sleep)', async () => {
    const lane = makeLane({ state: { inForce: false, linked: false } });
    const guard = route.createUplinkRoute({ linkState: lane.linkState, now: lane.now, sleep: lane.sleep });
    await guard.awaitReady();
    assert.equal(lane.reads(), 1, 'the fact is read once');
    assert.equal(lane.sleeps.length, 0, 'a non-outbound-only box never waits');
  });

  test('an outbound-only box with the uplink linked dispatches immediately', async () => {
    const lane = makeLane({ state: { inForce: true, linked: true } });
    const guard = route.createUplinkRoute({ linkState: lane.linkState, now: lane.now, sleep: lane.sleep });
    await guard.awaitReady();
    assert.equal(lane.reads(), 1);
    assert.equal(lane.sleeps.length, 0, 'a live link is never polled');
  });

  test('an outbound-only box whose uplink links after 3 s waits, then dispatches', async () => {
    const lane = makeLane({ state: { inForce: true, linked: false }, linkedAt: 3000 });
    const guard = route.createUplinkRoute({ linkState: lane.linkState, now: lane.now, sleep: lane.sleep });
    await guard.awaitReady();
    assert.deepEqual(lane.sleeps, [1000, 1000, 1000], 'three polls of the injected clock — no real sleep');
    assert.equal(lane.reads(), 4, 'one read up front, then one after each poll');
    assert.equal(lane.elapsed(), 3000, 'the wait is exactly the link delay');
  });

  test('an outbound-only box whose uplink stays down throws the typed RETRYABLE error', async () => {
    const lane = makeLane({ state: { inForce: true, linked: false } });
    const guard = route.createUplinkRoute({ linkState: lane.linkState, now: lane.now, sleep: lane.sleep });
    await assert.rejects(
      () => guard.awaitReady(),
      (error) => {
        assert.equal(error.code, 'forward_transport_refused');
        assert.equal(error.detail.code, 'forward_link_down');
        assert.equal(error.detail.retryable, true, 'the queue, not the lane, retries this');
        assert.equal(error.detail.waitedMs, 30000);
        assert.match(error.message, /forward_link_down: /);
        return true;
      },
    );
    assert.equal(lane.sleeps.length, 30, 'the wait is bounded at 30 s of injected clock');
    assert.equal(lane.elapsed(), 30000);
    assert.equal(lane.reads(), 31);
    // The typed error is exactly what `forward.js` classes TRANSIENT — the parking contract.
    assert.equal(forward.isTransientForwardError(route.forwardLinkDown('probe')), true);
  });

  test('the wait and the poll are configurable, and both are bounded by the wait', async () => {
    const lane = makeLane({ state: { inForce: true, linked: false } });
    const guard = route.createUplinkRoute({ linkState: lane.linkState, now: lane.now, sleep: lane.sleep, waitMs: 5000, pollMs: 500 });
    await assert.rejects(() => guard.awaitReady());
    assert.deepEqual(lane.sleeps, [500, 500, 500, 500, 500, 500, 500, 500, 500, 500]);
    assert.equal(lane.elapsed(), 5000);
    assert.equal(guard.waitMs, 5000);
    assert.equal(guard.pollMs, 500);
  });

  test('an UNREADABLE fact is UNKNOWN, never a failed forward (reader throwing / missing)', async () => {
    const throwing = makeLane({ state: { inForce: true, linked: false } });
    const bad = route.createUplinkRoute({
      linkState: async () => { throw new Error('the loopback status read failed'); },
      now: throwing.now,
      sleep: throwing.sleep,
    });
    await bad.awaitReady();
    assert.equal(throwing.sleeps.length, 0, 'an unreadable fact never parks a healthy box');

    const absent = route.createUplinkRoute({ linkState: undefined, now: throwing.now, sleep: throwing.sleep });
    await absent.awaitReady();
    assert.equal(throwing.sleeps.length, 0);

    const garbage = route.createUplinkRoute({ linkState: async () => 'not-an-object', now: throwing.now, sleep: throwing.sleep });
    await garbage.awaitReady();
    assert.equal(throwing.sleeps.length, 0);
  });
});

// ---------------------------------------------------------------------------------------------
// The production reader (`createSelfLinkState`) fails to UNKNOWN, never to a refusal
// ---------------------------------------------------------------------------------------------

describe('the loopback link-state reader answers UNKNOWN on every fault', () => {
  /** One `fetch` stand-in: `{ status, body }`, or a throw. */
  function fakeFetch(handler) {
    return async (url) => {
      const answer = handler(url);
      if (answer instanceof Error) throw answer;
      return { text: async () => answer };
    };
  }

  test('a live uplink row is read as {inForce:true, linked:true}', async () => {
    const reader = pool.createSelfLinkState({
      fetchImpl: fakeFetch(() => JSON.stringify({ ok: true, inForce: true, links: [{ kind: 'uplink', state: 'linked' }, { kind: 'mesh', state: 'linked' }] })),
    });
    assert.deepEqual(await reader(), { inForce: true, linked: true });
  });

  test('an unlinked uplink beside a linked MESH row is NOT "linked" (the mesh peer is not the route)', async () => {
    const reader = pool.createSelfLinkState({
      fetchImpl: fakeFetch(() => JSON.stringify({ ok: true, inForce: true, links: [{ kind: 'uplink', state: 'dialing' }, { kind: 'mesh', state: 'linked' }] })),
    });
    assert.deepEqual(await reader(), { inForce: true, linked: false });
  });

  test('a socket fault, a non-JSON body and a non-object body are all UNKNOWN (null)', async () => {
    for (const handler of [
      () => new Error('ECONNREFUSED'),
      () => '<html>not json</html>',
      () => 'null',
      () => '"a string"',
    ]) {
      const reader = pool.createSelfLinkState({ fetchImpl: fakeFetch(handler) });
      assert.equal(await reader(), null, `should be UNKNOWN for ${String(handler())}`);
    }
  });

  test('a body with no link rows at all reads as not-linked (a mesh row is never an uplink)', async () => {
    const reader = pool.createSelfLinkState({ fetchImpl: fakeFetch(() => JSON.stringify({ ok: true, inForce: true })) });
    assert.deepEqual(await reader(), { inForce: true, linked: false });
  });

  test('`inForce` is authoritative — a raw `outboundOnly:true` cannot gate a box the policy says is not in force', async () => {
    const reader = pool.createSelfLinkState({ fetchImpl: fakeFetch(() => JSON.stringify({ ok: true, inForce: false, outboundOnly: true })) });
    assert.deepEqual(await reader(), { inForce: false, linked: false });
  });

  test('an older CTM with no `inForce` key still answers the raw row', async () => {
    const reader = pool.createSelfLinkState({ fetchImpl: fakeFetch(() => JSON.stringify({ ok: true, outboundOnly: true, links: [{ kind: 'uplink', state: 'linked' }] })) });
    assert.deepEqual(await reader(), { inForce: true, linked: true });
  });

  test('an older CTM body without the fields reads as not-in-force (routing unchanged)', async () => {
    const reader = pool.createSelfLinkState({ fetchImpl: fakeFetch(() => JSON.stringify({ ok: true, self: {} })) });
    assert.deepEqual(await reader(), { inForce: false, linked: false });
  });
});

// ---------------------------------------------------------------------------------------------
// End to end: an outbound-only member's forward rides the uplink and NEVER a peer
// ---------------------------------------------------------------------------------------------

describe('an outbound-only member forwards over its uplink, never through a peer', () => {
  test('uplink down at submit, links 3 s later ⇒ ONE forward, over the uplink, peer untouched', async () => {
    const mirror = mkMirror();
    const lane = makeLane({ state: { inForce: true, linked: false }, linkedAt: 3000 });
    const { result, error, job } = await runCase(mirror, lane);
    assert.equal(error, null, `the forward must complete once the uplink links, got ${error && error.code}: ${error && error.message}`);
    assert.equal(result, 0);
    assert.equal(job.state, 'forwarded', 'the job is handed off to the integrator');
    assert.equal(job.reason, null);
    assert.equal(job.forwarded && job.forwarded.integrator, INTEGRATOR);
    // The packet went out exactly once, and only over the pool uplink.
    assert.deepEqual(lane.stages(), ['chunk', 'commit', 'chunk', 'commit', 'import'], 'one forward = one packet stream');
    assert.equal(lane.peerCalls.length, 0, 'the peer carrier was declared and walkable, and was never reached');
    // Every send happened AFTER the guard saw the link come up.
    const firstCall = lane.events.findIndex((event) => event.kind === 'call');
    const lastSleep = lane.events.reduce((last, event, index) => (event.kind === 'sleep' ? index : last), -1);
    assert.ok(firstCall > lastSleep, `the wait precedes the first byte out (${JSON.stringify(lane.events)})`);
    assert.deepEqual(lane.sleeps, [1000, 1000, 1000]);
  });

  test('uplink down for the whole wait ⇒ typed RETRYABLE park, nothing sent, peer untouched', async () => {
    const mirror = mkMirror();
    const lane = makeLane({ state: { inForce: true, linked: false } });
    const { result, error, job, stdout, stderr } = await runCase(mirror, lane);
    assert.equal(error, null, 'a transient link state is parked, never thrown at the lane');
    assert.equal(result, 0, 'the submit reports success-with-a-parked-job');
    assert.equal(lane.calls.length, 0, 'NOTHING left this box');
    assert.equal(lane.peerCalls.length, 0, 'and certainly nothing went through a peer');
    assert.equal(job.state, 'forwarding', 'the job is parked — not failed, not runnable here');
    assert.equal(job.reason, null);
    assert.equal(job.error, undefined);
    assert.ok(job.forwardPending, 'the outbox record the queue replays from');
    assert.equal(job.forwardPending.lastError.code, 'forward_transport_refused');
    assert.equal(job.forwardPending.lastError.detailCode, 'forward_link_down');
    assert.equal(job.forwardPending.attempts, 1);
    assert.ok(job.forwardPending.nextAttemptAt, 'the replay schedule is stored, not process-local');
    assert.match(`${stdout}${stderr}`, /parked/);
    assert.match(`${stdout}${stderr}`, /replays automatically/);
  });

  test('the queue replays the parked packet itself once the uplink is up (no lane resubmit)', async () => {
    const mirror = mkMirror();
    const lane = makeLane({ state: { inForce: true, linked: false } });
    const first = await runCase(mirror, lane);
    assert.equal(first.job.state, 'forwarding');
    assert.equal(lane.calls.length, 0);
    // The uplink links, and the stored backoff window opens (the sweep's own claim is the throttle).
    lane.state.linked = true;
    const pending = readJob(mirror, first.jobId).forwardPending;
    queue.updateJob(mirror.ctx.root, first.jobId, {
      forwardPending: { ...pending, nextAttemptAt: new Date(Date.now() - 1000).toISOString() },
    });
    const results = await forward.replayAllPendingForwards(mirror.ctx, {
      transport: first.transport,
      integratorRepo: INTEGRATOR_REPO,
      session: SESSION,
    });
    const hired = results.find((entry) => entry.jobId === first.jobId);
    assert.ok(hired && hired.forwarded, `the sweep re-sent the SAME packet: ${JSON.stringify(hired)}`);
    assert.equal(readJob(mirror, first.jobId).state, 'forwarded');
    assert.deepEqual(lane.stages(), ['chunk', 'commit', 'chunk', 'commit', 'import'], 'one more packet stream, over the uplink');
    assert.equal(lane.peerCalls.length, 0, 'the replay never falls back to a peer either');
  });

  test('a busy local hub (`hub_busy`) parks an outbound-only forward as a retryable wait and never reaches the peer carrier', async () => {
    const mirror = mkMirror();
    const lane = makeLane({ state: { inForce: true, linked: true } });
    lane.callBridge = async (request) => {
      lane.calls.push(request);
      return { ok: false, error: { code: 'hub_busy', message: '4 requests already in flight for machine ctm-fixture-self' } };
    };
    const { result, error, job } = await runCase(mirror, lane);
    assert.equal(error, null, 'a busy hub is parked, never thrown at the lane');
    assert.equal(result, 0, 'the submit reports success-with-a-parked-job');
    assert.equal(job.state, 'forwarding', 'parked in the outbox — not failed');
    assert.equal(job.reason, null);
    assert.ok(job.forwardPending, 'the outbox record the queue replays from');
    assert.equal(job.forwardPending.lastError.detailCode, 'forward_link_down', 'kept on the uplink as the retryable park');
    assert.equal(lane.peerCalls.length, 0, 'the walk never fell through to the peer carrier');
    assert.ok(job.forwardPending.nextAttemptAt, 'the replay schedule is stored');
  });

  test('the guard is wired by the PRODUCTION caller too (createPoolTransport builds it from `linkState`)', async () => {
    // A pool transport built with only the `linkState` seam — the shape `forward.js#carrierTransport`
    // hands it in production — must still hold the forward when the link is down.
    const mirror = mkMirror();
    const lane = makeLane({ state: { inForce: true, linked: false } });
    const transport = pool.createPoolTransport({ machine: INTEGRATOR, callerSessionId: SESSION, callBridge: lane.callBridge, linkState: lane.linkState, now: lane.now, sleep: lane.sleep });
    const job = world.seedJob({ repo: mirror.repo }, { branch: 'main', tip: mirror.tip, session: SESSION, title: 'wiring case' });
    jobIds.push(job.id);
    await assert.rejects(
      () => transport.forwardPacket({ bundlePath: '/tmp/nope.bundle', packetPath: '/tmp/nope.json', repo: INTEGRATOR_REPO, from: 'box-b', jobId: job.id }),
      (error) => {
        assert.equal(error.detail && error.detail.code, 'forward_link_down');
        return true;
      },
      'the packet send is refused before the source file is even read',
    );
    assert.equal(lane.calls.length, 0);
  });
});

// ---------------------------------------------------------------------------------------------
// A box that is NOT outbound-only keeps its current routing, byte for byte
// ---------------------------------------------------------------------------------------------

describe('a member that is NOT outbound-only routes exactly as before', () => {
  test('inForce:false with the uplink down ⇒ the forward is not gated at all', async () => {
    const mirror = mkMirror();
    const lane = makeLane({ state: { inForce: false, linked: false } });
    const { result, error, job } = await runCase(mirror, lane);
    assert.equal(error, null);
    assert.equal(result, 0);
    assert.equal(job.state, 'forwarded', 'unchanged: the carrier walk runs as it always did');
    assert.deepEqual(lane.stages(), ['chunk', 'commit', 'chunk', 'commit', 'import']);
    assert.equal(lane.sleeps.length, 0, 'no wait is introduced for a box the policy does not cover');
    assert.equal(lane.reads(), 1, 'exactly the one preflight read');
  });

  test('no guard reader at all ⇒ the earlier path (route null) is untouched', async () => {
    const mirror = mkMirror();
    const lane = makeLane({ state: { inForce: true, linked: false } });
    const { result, error, job } = await runCase(mirror, lane, { linkState: null });
    assert.equal(error, null);
    assert.equal(result, 0);
    assert.equal(job.state, 'forwarded');
    assert.equal(lane.reads(), 0, 'no reader, no read');
    assert.equal(lane.peerCalls.length, 0);
  });

  test('an UNKNOWN fact on an outbound-only box keeps today\'s routing (never parks healthy work)', async () => {
    const mirror = mkMirror();
    const lane = makeLane({ state: { inForce: true, linked: false } });
    const { result, error, job } = await runCase(mirror, lane, { linkState: async () => { throw new Error('status read failed'); } });
    assert.equal(error, null);
    assert.equal(result, 0);
    assert.equal(job.state, 'forwarded', 'an unreadable fact must not park a healthy member');
    assert.deepEqual(lane.stages(), ['chunk', 'commit', 'chunk', 'commit', 'import']);
  });
});

// ---------------------------------------------------------------------------------------------
// Fixture teardown
// ---------------------------------------------------------------------------------------------

before(() => {
  assert.equal(typeof forward.maybeForward, 'function');
  assert.equal(typeof forward.replayAllPendingForwards, 'function');
});

after(async () => {
  // `buildPacket` writes the bundle + packet into os.tmpdir() under `land-forward-<jobId>.*`.
  for (const jobId of jobIds) {
    for (const name of [`land-forward-${jobId}.bundle`, `land-forward-${jobId}.json`]) {
      fs.rmSync(path.join(os.tmpdir(), name), { force: true });
    }
  }
  // The world helper pinned this process's trust reader to its scratch roots; leave it as found.
  require('../lib/trusted-repos')._reset();
  await world.cleanup();
});
