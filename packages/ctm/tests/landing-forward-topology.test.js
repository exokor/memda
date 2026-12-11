'use strict';

// THE TOPOLOGY REGRESSION MATRIX — one case per carrier shape. It exists because the
// workspace `hub_bridge_not_on_reach` refusal was introduced by the reverse-reach change and survived
// review with NO test exercising it: no `landing-*.test.js` referenced the reach link store, and no
// fixture could fake a link KIND (lib/hub-bridge.js:301 reached the module singleton). It pins every
// pool shape against the link-store seam.
// a live kind:'pool' row (the pool uplink b2 — the observed topology)
// forwards; the job reaches `forwarded` and NOT `forward_transport_refused`.
// a live kind:'grant' row (b1) is refused TERMINALLY, with a non-empty
// `nextStep.commands`, and no job is left in a non-terminal, non-handed-off state.
// the shapes that must forward: hub-dials-box control (a1), mesh control (a2),
// LAN-paired attested peer (c), local-origin (e1), relay.<op> naming (e2).
// ctm-relay (d1) and the remote-relay message envelope (d2) are asserted NOT to be
// landing carriers, documenting the boundary.
// the matrix is EXHAUSTIVE over link kinds: the reach-kind domain is derived from
// lib/reach-links.js `linkKind` (KIND_GRANT/KIND_POOL), every modelled kind is
// classified, and an unclassified kind fails — there is no `default:` that passes.
// The invariant after every case — refusal or success — the job is terminal or handed off.
// WHAT IS REAL here (the topology is tested by injecting a link store, never by standing up a real
// reach link): the forward ENTRY (`lib/landing/forward.js#maybeForward`), the pool carrier, the hub
// DISPATCHER (`lib/hub-bridge.js#handleRequest`) and its kind-aware predicate. What is faked is STATE
// only: the live reach-link row (through `getLinkStore` dep) and the far op's own I/O. No server, no
// port, no real socket, no outliving timer — `callBridge` is injected, so the transport's HTTP client
// never runs.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createWorldRegistry } = require('./helpers/landing-world');
const forward = require('../lib/landing/forward');
const pool = require('../lib/landing/forward-pool-transport');
const hubBridge = require('../lib/hub-bridge');
const reachLinks = require('../lib/reach-links');
// unit for the MIRROR's own view of the integrator's reach-link KIND.
const { integratorLinkKind, LINK_KIND_UNKNOWN } = require('../lib/landing/forward-link-kind');
const relayProtocol = require('../lib/remote-relay-protocol');
const { loadLandingConfig } = require('../lib/landing/config');
// The state VOCABULARY has ONE owner (lib/landing/queue/init/01.js#JOB_STATES/TERMINAL_STATES/
// HANDED_OFF_STATES,:65/:69/:74) and every other site reads it through the queue FACADE — the rule the
// landing-state-vocab lint enforces and tests/landing-state-vocab.test.js pins.
const queue = require('../lib/landing/queue');

const { JOB_STATES, TERMINAL_STATES, HANDED_OFF_STATES } = queue;

const world = createWorldRegistry();

// The CALLER's machine id — the MIRROR the integrator's reach guard reads (lib/hub-bridge.js:635 pins
// `link.machineInstanceId` to the caller, and proves it owns `callerSessionId`). Synthetic here; an
// on-disk row has this shape — a row of kind 'pool'.
const MIRROR_MACHINE = 'ctm-mirror-box';
// THIS box's own instance id — the local-origin lane's machine (e1: no hub, in-process).
const HUB_MACHINE = 'ctm-hub-laptop-3456-0000aa';
const SESSION = 'deadbeef-8a4d-4e19-b7c2-9d0e1f3a6b58';
const RID = 'rid-topology-1';
// The integrator checkout the pool carrier files the packet under (`deps.integratorRepo`).
const INTEGRATOR_REPO = '/srv/integrator/tools';
const OP = 'landing.forward';
// The relay-first spelling of the SAME op as the e2 row.
const RELAY_OP = 'relay.landing.forward';

// Several matrix cases share ONE scratch mirror repo (its tip is the packet's `tip`); each case seeds
// its own job, so the queue never carries two cases' state at once.
let repo = '';
let base = '';
let tip = '';
const jobIds = [];

// The far end: the REAL hub dispatcher with a tier-'none' stub of the forwarded op

/**
 * The shape the receiver's op answers with, per stage (lib/landing/forward-op.js). It is the SAME
 * in-memory shape tests/landing-stranded-set.test.js's `opBridge` answers — the transport's
 * `forwardPacket` is what is under test, not the op's own child processes, so the op is a stub here.
 */
function forwardOpStage(args) {
  const stage = args && args.stage;
  if (stage === 'probe') return { ok: true, op_version: 1, role: 'integrator', boxId: 'box-a', integrator: 'box-a' };
  if (stage === 'chunk') return { ok: true, received: Number(args.offset) || 0 };
  if (stage === 'commit') return { ok: true, path: '/srv/integrator/landing-inbox/box-b/j1/bundle', bytes: Number(args.size) || 0, sha256: args.sha256 };
  if (stage === 'abort') return { ok: true, removed: true };
  if (stage === 'import') return { status: 0, stdout: `${JSON.stringify({ contract: 1, ok: true, jobId: 'j-remote-1' })}\n`, stderr: '' };
  if (stage === 'inspect') return { status: 0, stdout: `${JSON.stringify({ contract: 1, job: { id: 'j-remote-1', state: 'queued' } })}\n`, stderr: '' };
  throw new Error(`the topology matrix sent an unexpected stage: ${JSON.stringify(stage)}`);
}

// The op is registered by lib/landing/forward-op.js in production; this file drives the dispatcher with
// an injected link store, so a tier-'none' stub is what reaches the guard.
// The registry is a MODULE SINGLETON (lib/hub-bridge.js:191 `OPS`, which `_resetForTests` does NOT
// clear). Under `--tier unit` the launcher loads several files into ONE child process, so a sibling
// member that registers the REAL host ops — tests/hub-bridge-access.test.js:163 `registerHostOps`,
// and its peers — overwrites this stub for the rest of the process. Bundle membership/order comes from
// the timings-driven packer, so whether this file runs before or after that member varies run to run:
// when it runs after, `landing.forward` is the real op, its `validateRepo` realpaths the test's
// synthetic `INTEGRATOR_REPO` (`/srv/integrator/tools`), and the dispatch answers `repo_invalid`
// (ENOENT) — the exact recorded flake. Re-installing the stub from the file's own `before` (below),
// which node:test runs after every sibling member has finished, pins the dispatch under test back to
// this file's stub no matter what any sibling registered.
function installOpStubs() {
  hubBridge.registerOp(OP, { tier: 'none', run: async (args) => forwardOpStage(args) });
  hubBridge.registerOp(RELAY_OP, { tier: 'none', run: async (args) => forwardOpStage(args) });
}
installOpStubs();

/** A fake live-link store: `live(id)` answers the one row the case set for that id (else null). */
function fakeStore(rows) {
  return { live: (id) => rows[id] || null };
}

/** The dispatcher's deps bag — identity, an ownership resolver binding SESSION to `linkMachine`, store. */
function depsFor(rows, linkMachine) {
  return {
    selfIdentity: () => ({ instanceId: HUB_MACHINE, displayName: 'Hub Laptop' }),
    getMirrorSessionMachine: (id) => (id === SESSION ? { machineInstanceId: linkMachine } : null),
    getLinkStore: () => fakeStore(rows),
  };
}

/**
 * The `callBridge` the pool carrier takes — the REAL dispatcher at the far end, over the case's fake
 * store. It follows the one contract the memda client keeps (`{ok:true,result}` / `{ok:false,error}`).
 *
 * `op` lets the relay-first case (e2) carry its frame under `relay.landing.forward`: a relay-dispatched
 * call NAMES the relay form, and both names must reach the same guard.
 */
function callBridgeFor({ rows, link, op = OP }) {
  return async function callBridge(request) {
    hubBridge._resetForTests();
    hubBridge.configure(depsFor(rows, link.machineInstanceId));
    const frame = {
      v: hubBridge.BRIDGE_VERSION,
      rid: RID,
      op,
      callerSessionId: request.callerSessionId,
      args: request.args,
    };
    let reply = null;
    await hubBridge.handleRequest(link, frame, (sent) => { reply = sent; });
    assert.ok(reply, 'the dispatcher answered with exactly one frame');
    return reply;
  };
}

// The topology table — one row per shape, each with the link, the store, and the verdict

const controlLink = { kind: 'control', machineInstanceId: MIRROR_MACHINE, machineName: 'Mirror Box' };

const TOPOLOGY = Object.freeze([
  {
    id: 'b2',
    group: 'pool',
    kind: reachLinks.KIND_POOL,
    title: "pool uplink (b2) — the integrator reaches the mirror over a live kind:'pool' row",
    link: controlLink,
    rows: { [MIRROR_MACHINE]: { kind: reachLinks.KIND_POOL } },
    expect: 'forward',
  },
  {
    id: 'b1',
    group: 'grant',
    kind: reachLinks.KIND_GRANT,
    title: "session-plane reach (b1) — a live kind:'grant' row",
    link: controlLink,
    rows: { [MIRROR_MACHINE]: { kind: reachLinks.KIND_GRANT } },
    expect: 'refuse',
  },
  {
    id: 'a1',
    group: 'control',
    kind: 'control',
    title: 'hub dials box (a1) — classic control WS, no reach row',
    link: controlLink,
    rows: {},
    expect: 'forward',
  },
  {
    id: 'a2',
    group: 'control',
    kind: 'control',
    title: 'hub→box mesh control link (a2) — control-carried, no reach row',
    link: controlLink,
    rows: {},
    expect: 'forward',
  },
  {
    id: 'c',
    group: 'control',
    kind: 'peer',
    title: "LAN-paired direct peer (c) — {kind:'peer', sessionAttested:true}, even beside a grant row",
    link: { kind: 'peer', sessionAttested: true, machineInstanceId: MIRROR_MACHINE, machineName: 'Mirror Box' },
    // the attested link is full-plane and cryptographically attributed, so the reach ROW is
    // irrelevant — set one anyway so a regression that stops exempting the peer link is caught here.
    rows: { [MIRROR_MACHINE]: { kind: reachLinks.KIND_GRANT } },
    expect: 'forward',
  },
  {
    id: 'e1',
    group: 'control',
    kind: 'local',
    title: 'local-origin lane (e1) — no hub configured, the op runs for THIS box',
    link: { kind: 'control', machineInstanceId: HUB_MACHINE, machineName: 'Hub Laptop' },
    rows: {},
    expect: 'forward',
  },
  {
    id: 'e2',
    group: 'control',
    kind: 'relay',
    title: 'relay-first op naming (e2) — relay.landing.forward over the control lane',
    link: controlLink,
    rows: {},
    op: RELAY_OP,
    expect: 'forward',
  },
]);

// The harness — drive the REAL maybeForward, leaving a REAL job

/**
 * Record a case's human lines, WITHOUT diverting them: the writer is a copy, not a sink.
 *
 * A sink here is a real trap (it cost this file its first two suites): `forward.maybeForward` prints
 * with `process.stdout.write`, so the natural move is to swap that method out and swallow the chatter.
 * But the test runner writes its OWN TAP for the tests in flight through the same method, so a swap
 * that returns `true` without writing drops the runner's output too and the reported count silently
 * shrinks. `tests-integration/landing-forward.test.js:727` records the same finding (its stub steps run
 * in child processes for exactly this reason). Copy-then-forward keeps the count honest; the runner
 * turns the copied lines into `#` comments, which is where human output belongs in TAP.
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

/** The invariant: a job must be terminal OR handed off — never left runnable on the mirror. */
function assertNothingStranded(job, label) {
  assert.ok(JOB_STATES.includes(job.state), `${label}: ${JSON.stringify(job.state)} is not a canonical state`);
  assert.ok(
    TERMINAL_STATES.includes(job.state) || HANDED_OFF_STATES.includes(job.state),
    `${label}: job ${job.id} is ${JSON.stringify(job.state)} — neither terminal nor handed off (it would strand here)`,
  );
}

/**
 * Run ONE matrix row through the REAL forward entry: seed a job, build the packet, and hand it to the
 * injected pool carrier whose `callBridge` is the real dispatcher over the case's fake store.
 *
 * @param {object} [extraDeps] extra `deps` for `maybeForward` .
 * @returns {{result:number|null, error:Error|null, job:object, stdout:string, stderr:string, bridgeCalls:number}}
 */
async function runCase(entry, extraDeps = {}) {
  const job = world.seedJob({ repo }, { branch: 'main', tip, session: SESSION, title: `${entry.id}: ${entry.title}` });
  jobIds.push(job.id);
  const bridge = callBridgeFor({ rows: entry.rows, link: entry.link, op: entry.op });
  // Count dispatches, so a case can prove a refusal happened BEFORE any carrier reached the far end.
  let bridgeCalls = 0;
  const transport = pool.createPoolTransport({
    machine: MIRROR_MACHINE,
    callerSessionId: SESSION,
    callBridge: (request) => { bridgeCalls += 1; return bridge(request); },
  });
  const ctx = { cwd: repo, top: repo, common: path.join(repo, '.git'), root: path.join(repo, '.git', 'landing') };
  const config = loadLandingConfig(repo);
  let result = null;
  let error = null;
  const { stdout, stderr } = await quietly(async () => {
    try {
      result = await forward.maybeForward(
        { ctx, config, cwd: repo, job, branch: 'main', tip, session: SESSION, opts: { flags: new Set(), values: {} } },
        { transport, integratorRepo: INTEGRATOR_REPO, ...extraDeps },
      );
    } catch (caught) {
      error = caught;
    }
  });
  return { result, error, job: readJob(job.id), stdout, stderr, bridgeCalls };
}

// Fixture

before(() => {
  // Re-pin the op stubs: a sibling bundle member (same process, `--tier unit`) may have registered the
  // REAL `landing.forward` since this file was required. See `installOpStubs`.
  installOpStubs();
  repo = world.mkTmp('ctm-forward-topology-');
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
  base = world.runOk(repo, ['rev-parse', 'HEAD']).trim();
  // The mirror's view of the target it forwards against (`forward.js#originTip`).
  world.runOk(repo, ['update-ref', 'refs/remotes/origin/main', base]);
  tip = world.commitFile(repo, 'feat.txt', 'feat\n', 'feat: add feat.txt');
});

after(async () => {
  // `buildPacket` writes the bundle + packet into os.tmpdir under `land-forward-<jobId>.*`.
  for (const jobId of jobIds) {
    for (const name of [`land-forward-${jobId}.bundle`, `land-forward-${jobId}.json`]) {
      fs.rmSync(path.join(require('node:os').tmpdir(), name), { force: true });
    }
  }
  // The world helper pinned this process's trust reader to its scratch roots; leave it as found.
  require('../lib/trusted-repos')._reset();
  await world.cleanup();
});

// the pool regression: a kind:'pool' row forwards

describe('the pool uplink forwards (the observed topology b2)', () => {
  test('a live kind:pool row ⇒ the forward completes and the job reaches `forwarded`', async () => {
    const entry = TOPOLOGY.find((row) => row.id === 'b2');
    // Guard the fixture itself: the row under test really is the pool kind.
    assert.equal(entry.rows[MIRROR_MACHINE].kind, reachLinks.KIND_POOL);
    const { result, error, job } = await runCase(entry);
    assert.equal(error, null, `a pool uplink must carry the hub bridge, got ${error && error.code}: ${error && error.message}`);
    assert.equal(result, 0, 'the CLI-facing entry reports success');
    assert.equal(job.state, 'forwarded', 'the job is handed off to the integrator');
    assert.equal(job.reason, null);
    assert.notEqual(job.error && job.error.code, 'forward_transport_refused', 'the defect code never appears');
    assert.equal(job.forwarded && job.forwarded.integrator, 'box-a');
    assertNothingStranded(job, 'b2');
  });

  test('the pool row is NOT refused at the dispatcher (no hub_bridge_not_on_reach frame)', async () => {
    const entry = TOPOLOGY.find((row) => row.id === 'b2');
    const bridge = callBridgeFor({ rows: entry.rows, link: entry.link });
    const reply = await bridge({ callerSessionId: SESSION, op: OP, args: { stage: 'probe', repo: INTEGRATOR_REPO } });
    assert.equal(reply.ok, true, `the hub dispatched the op: ${JSON.stringify(reply.error || null)}`);
    assert.notEqual(reply.error && reply.error.code, 'hub_bridge_not_on_reach');
  });
});

// a kind:'grant' row is refused terminally, with a remedy, and strands nothing

describe('the session-plane reach leg refuses terminally, with its repair (b1)', () => {
  test('a live kind:grant row ⇒ a terminal refusal naming nextStep.commands, job not stranded', async () => {
    const entry = TOPOLOGY.find((row) => row.id === 'b1');
    assert.equal(entry.rows[MIRROR_MACHINE].kind, reachLinks.KIND_GRANT);
    const { error, job } = await runCase(entry);
    assert.ok(error, 'the forward is refused, not silently landed');
    assert.equal(error.code, pool.REFUSED_CODE);
    assert.equal(error.detail.code, 'hub_bridge_not_on_reach');
    // the refusal an operator must resolve names the exact repair.
    assert.ok(error.detail.nextStep, 'a terminal refusal carries its remedy');
    assert.ok(Array.isArray(error.detail.nextStep.commands), 'nextStep.commands is a list');
    assert.ok(error.detail.nextStep.commands.length > 0, 'the remedy is non-empty');
    for (const command of error.detail.nextStep.commands) {
      assert.equal(typeof command, 'string');
      assert.ok(command.trim().length > 0, 'no blank command is offered');
    }
    // a wrong-plane link heals by reconfiguration, never by waiting — TERMINAL, not transient.
    assert.equal(forward.isTransientForwardError(error), false, 'the refusal is permanent by omission, not transient');
    assert.equal(job.state, 'failed', 'the job is finished failed, not left runnable');
    assert.equal(job.reason, 'forward_failed');
    assertNothingStranded(job, 'b1');
  });

  test('the empty-labelled job is finished with the refusal code, never left queued', async () => {
    const entry = TOPOLOGY.find((row) => row.id === 'b1');
    const { job } = await runCase(entry);
    assert.equal(job.error.code, 'forward_transport_refused');
    assert.equal(TERMINAL_STATES.includes(job.state), true, 'a terminal state is where the mirror leaves it');
    assert.equal(HANDED_OFF_STATES.includes(job.state), false, 'nothing was handed off to an integrator');
  });
});

// the shapes that must forward

describe('the control, peer, local and relay-naming shapes forward', () => {
  for (const entry of TOPOLOGY.filter((row) => row.group === 'control')) {
    test(`${entry.id} — ${entry.title}`, async () => {
      const { result, error, job } = await runCase(entry);
      assert.equal(error, null, `${entry.id} must forward, got ${error && error.code}: ${error && error.message}`);
      assert.equal(result, 0);
      assert.equal(job.state, 'forwarded');
      assert.equal(job.reason, null);
      assertNothingStranded(job, `${entry.id}`);
    });
  }
});

// every case above left no job stranded (checked per case; this proves the table is covered)

describe('nothing is stranded by the matrix', () => {
  test('the matrix exercised every carrier shape, and each left its job terminal or handed off', () => {
    const ids = TOPOLOGY.map((row) => row.id).sort();
    assert.deepEqual(ids, ['a1', 'a2', 'b1', 'b2', 'c', 'e1', 'e2'], 'one case per row');
    // The per-case assertions above already ran assertNothingStranded; this pins the COVERAGE, so a
    // deleted case cannot quietly shrink the matrix.
    for (const entry of TOPOLOGY) {
      assert.ok(entry.expect === 'forward' || entry.expect === 'refuse', `${entry.id}: a verdict is declared`);
    }
  });
});

// the relay planes are NOT landing carriers (the boundary, documented)

describe('ctm-relay (d1) and the remote-relay envelope (d2) are not landing carriers', () => {
  test('d1: the raw-TLS relay tunnel is not a forward transport this build knows', () => {
    // d1 is a blind SNI TLS tunnel (ctm-relay/server.js) — raw TLS, no bridge frame, no op. It
    // cannot be stood up in-process, so the NEGATIVE is asserted at the carrier-selection seam: the
    // forward knows exactly TWO carrier names, and a relay name is refused, never silently chosen.
    assert.equal(forward.POOL_TRANSPORT, 'pool');
    assert.equal(forward.LOCAL_TRANSPORT, 'local');
    assert.throws(
      () => forward.transportFor(process.cwd(), { via: 'ctm-relay' }),
      (error) => {
        assert.equal(error.code, 'integrator_unreachable');
        assert.match(error.message, /is not a forward transport this build knows \(only "pool" or "local"\)/);
        return true;
      },
      'a relay-named carrier is refused at selection',
    );
    // And no relayable op names the raw tunnel as a lane.
    assert.equal(hubBridge.RELAYABLE_OPS.some((name) => /ctm-relay|tls|tunnel/i.test(name)), false);
  });

  test('d2: the remote-relay message envelope names no landing op', async () => {
    // d2 is the phone-plane envelope: its message
    // TYPES are not bridge ops, so none can carry a landing. Asserted at the dispatcher (the
    // permitted form: `op_unknown` / not in RELAYABLE_OPS) for EVERY envelope type.
    const types = Object.keys(relayProtocol.MESSAGE_REGISTRY);
    assert.ok(types.length > 0, 'the envelope registry is non-empty');
    for (const type of types) {
      assert.equal(hubBridge.RELAYABLE_OPS.includes(type), false, `${type} is not a relayable bridge op`);
      hubBridge._resetForTests();
      hubBridge.configure(depsFor({}, MIRROR_MACHINE));
      let reply = null;
      await hubBridge.handleRequest(controlLink, { v: hubBridge.BRIDGE_VERSION, rid: RID, op: type, callerSessionId: SESSION, args: {} }, (sent) => { reply = sent; });
      assert.equal(reply.error && reply.error.code, 'op_unknown', `${type} is not a bridge op`);
    }
    // The ONE landing op is the purpose-scoped one (and its relay form), never an envelope type.
    assert.ok(hubBridge.RELAYABLE_OPS.includes(OP), 'landing.forward is the only landing carrier');
    assert.equal(hubBridge.listOps().includes(RELAY_OP), true, 'the relay form is a registered op name');
  });
});

// exhaustive over link kinds (no default-pass)

describe('the matrix is exhaustive over link kinds', () => {
  // The reach-kind domain (lib/reach-links.js:180-184) plus the non-reach link kinds the matrix
  // models. A kind NOT in this map fails the test below — an unclassified kind is a red, not a pass.
  const CLASSIFICATION = Object.freeze({
    [reachLinks.KIND_GRANT]: { carrier: false, why: 'session-plane reach leg — lib/hub-bridge.js:639' },
    [reachLinks.KIND_POOL]: { carrier: true, why: 'pool uplink: full machine plane, carries the hub bridge' },
    control: { carrier: true, why: 'hub-dials-box / mesh control WS ( a1/a2)' },
    peer: { carrier: true, why: 'attested peer link attribution replaces the reach refusal ( c)' },
    local: { carrier: true, why: 'local-origin lane, no hub ( e1)' },
    relay: { carrier: true, why: 'relay.<op> naming over the control lane ( e2)' },
    // The two planes that are deliberately NOT carriers — asserted in the tests above.
    'ctm-relay-tls': { carrier: false, why: 'raw-TLS phone tunnel, no bridge op ( d1)' },
    'remote-relay-envelope': { carrier: false, why: 'phone-plane message envelope ( d2)' },
  });
  // Kinds the tests assert as non-carriers (they cannot ride a bridge op at all).
  const PLANE_KINDS = Object.freeze(['ctm-relay-tls', 'remote-relay-envelope']);
  const BRIDGE_LINK_KINDS = Object.freeze(['control', 'peer', 'local', 'relay']);

  test('linkKind only ever answers a reach kind (the domain is closed)', () => {
    const reachKinds = [reachLinks.KIND_GRANT, reachLinks.KIND_POOL];
    const inputs = [undefined, null, '', 'pool', 'POOL', ' Pool ', 'grant', 'GRANT', 'nonsense', 42, {}, [], true];
    for (const raw of inputs) {
      assert.ok(reachKinds.includes(reachLinks.linkKind(raw, '')), `linkKind(${JSON.stringify(raw)}) stays in the reach domain`);
    }
    // A pool CREDENTIAL makes the row 'pool' even with no declared kind (reach-links.js:183).
    assert.equal(reachLinks.linkKind('', 'ctmpool1_abc.def'), reachLinks.KIND_POOL);
    assert.equal(reachLinks.linkKind('', 'ctmattach1_x.y'), reachLinks.KIND_GRANT);
  });

  test('every modelled kind is classified, and the matrix covers every carrier kind', () => {
    const modelled = new Set([reachLinks.KIND_GRANT, reachLinks.KIND_POOL, ...BRIDGE_LINK_KINDS, ...PLANE_KINDS]);
    for (const kind of modelled) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(CLASSIFICATION, kind),
        `link kind ${JSON.stringify(kind)} is UNCLASSIFIED — classify it in the matrix (no default-pass)`,
      );
    }
    // No `default:` that silently passes: an unknown kind is not classified, so it would fail above.
    for (const bogus of ['quantum', '', 'Control', 'PEER']) {
      assert.equal(Object.prototype.hasOwnProperty.call(CLASSIFICATION, bogus), false, `${JSON.stringify(bogus)} is not a real kind`);
    }
    // The matrix carries a case for every CARRIER kind, and the one non-carrier reach kind (grant).
    const carrierKinds = [...modelled].filter((kind) => CLASSIFICATION[kind].carrier);
    const matrixKinds = new Set(TOPOLOGY.map((row) => row.kind));
    for (const kind of carrierKinds) {
      assert.ok(matrixKinds.has(kind), `the matrix has no case for carrier kind ${JSON.stringify(kind)}`);
    }
    assert.ok(matrixKinds.has(reachLinks.KIND_GRANT), 'the matrix carries the session-plane refusal case');
    // The two plane kinds are non-carriers and are asserted by the tests, not by a matrix row.
    for (const kind of PLANE_KINDS) assert.equal(CLASSIFICATION[kind].carrier, false);
    assert.equal(CLASSIFICATION[reachLinks.KIND_GRANT].carrier, false);
    assert.equal(CLASSIFICATION[reachLinks.KIND_POOL].carrier, true);
  });
});

// the submit-time preflight reads the MIRROR's OWN reach-link store (not `deps.linkKind`)

describe("the production caller supplies the peer's link kind from the mirror store", () => {
  // The integrator's INSTANCE id — what the reach-link store keys a row by (`grantorInstanceId`) and
  // what the pool carrier targets. `.ctm.json#landing.integrator` is a neutral committed BOX id, so a
  // real box-local `landing.integratorMachine` mapping names the peer (forward.js:167-172).
  const INTEGRATOR_MACHINE = 'ctm-integrator-3456';

  test('a live grant row in the MIRROR store refuses at SUBMIT — the carrier never runs', async () => {
    const entry = TOPOLOGY.find((row) => row.id === 'b1');
    const asked = [];
    const store = {
      live: (id) => { asked.push(id); return id === INTEGRATOR_MACHINE ? { kind: reachLinks.KIND_GRANT } : null; },
    };
    // Wire the store the PRODUCTION way — nothing named `deps.linkKind` is passed, so the kind can
    // only have come from the reader added here.
    world.runOk(repo, ['config', 'landing.integratorMachine', INTEGRATOR_MACHINE]);
    let outcome;
    try {
      outcome = await runCase(entry, { getLinkStore: () => store });
    } finally {
      world.runOk(repo, ['config', '--unset', 'landing.integratorMachine']);
    }
    const { error, job, bridgeCalls } = outcome;
    assert.ok(error, 'the submit fails');
    assert.equal(error.code, pool.REFUSED_CODE);
    // The PREFLIGHT's own message (forward.js#preflightRefusal), not the far end's hub-bridge refusal.
    assert.match(error.message, /no declared carrier can serve this peer/);
    assert.equal(error.detail && error.detail.linkKind, reachLinks.KIND_GRANT);
    assert.equal(bridgeCalls, 0, 'the carrier that cannot serve this link kind was never dispatched');
    // The reader was asked for the peer id the box-local mapping names, and only that.
    assert.deepEqual(asked, [INTEGRATOR_MACHINE]);
    assert.equal(job.state, 'failed', 'the job is finished failed synchronously — never parked');
    assert.equal(job.forwardPending, undefined, 'the job is not parked for replay');
    assert.equal(job.forwardPreflight, undefined, 'a known kind is not a skipped preflight');
    assertNothingStranded(job, 'grant');
  });

  test('an UNKNOWN kind (no live row) is RECORDED on the job and the walk proceeds', async () => {
    const entry = TOPOLOGY.find((row) => row.id === 'b2');
    const store = { live: () => null }; // no live row names the peer
    const { result, error, job } = await runCase(entry, { getLinkStore: () => store });
    assert.equal(error, null, `an unknown kind must never refuse a submit, got ${error && error.message}`);
    assert.equal(result, 0);
    assert.equal(job.state, 'forwarded', 'the forward runs over the ordered walk unchanged');
    assert.deepEqual(job.forwardPreflight, { skipped: true, reason: 'no_row' }, 'the skip and its reason are on the job');
    assertNothingStranded(job, 'unknown');
  });

  test('a display-name `landing.integratorMachine` resolves the row `live()` cannot key on', async () => {
    const entry = TOPOLOGY.find((row) => row.id === 'b1');
    // The store row is keyed by INSTANCE id (what the pool carrier targets) but carries the display
    // NAME the box-local config names. `live` cannot key on the name, so the reader must fall back
    // to `list` — otherwise the preflight stays inert on this box.
    const store = {
      live: (id) => (id === INTEGRATOR_MACHINE ? { kind: reachLinks.KIND_GRANT } : null),
      list: () => [{ grantorInstanceId: INTEGRATOR_MACHINE, grantorName: 'Integrator Box', kind: reachLinks.KIND_GRANT, live: true }],
    };
    world.runOk(repo, ['config', 'landing.integratorMachine', 'Integrator Box']);
    let outcome;
    try {
      outcome = await runCase(entry, { getLinkStore: () => store });
    } finally {
      world.runOk(repo, ['config', '--unset', 'landing.integratorMachine']);
    }
    const { error, job, bridgeCalls } = outcome;
    assert.ok(error, 'the display-name config narrows at the preflight exactly like an instance id');
    assert.equal(error.code, pool.REFUSED_CODE);
    assert.match(error.message, /no declared carrier can serve this peer/);
    assert.equal(error.detail && error.detail.linkKind, reachLinks.KIND_GRANT);
    assert.equal(bridgeCalls, 0, 'the carrier that cannot serve this link kind was never dispatched');
    assert.equal(job.state, 'failed', 'the job is finished failed synchronously — never parked');
    assert.equal(job.forwardPreflight, undefined, 'the display name resolved a kind — not a skipped preflight');
    assertNothingStranded(job, 'display-name config');
  });
});

// the link-kind unit

// the MIRROR's own
// view of the integrator's reach-LINK KIND, which the submit-time carrier preflight narrows on.
// The unit under test is lib/landing/forward-link-kind.js — the ONE place a kind is read out of the
// reach-link store for a peer id. It reads the store's EXISTING `live` reader (reach-links.js:623),
// which keys rows by `grantorInstanceId` and returns `{egressUrl, grantToken, linkId, kind}` while the
// link is attached, else `null`. The store is injected (never a real reach link in-test).
// The binding rule: UNKNOWN NEVER FAILS THE SUBMIT. Every miss answers
// `kind: null` with a reason — a missing live row, an ambiguous display name, an absent store, a
// store that throws — so the caller falls through to the ordered carrier walk instead of refusing a
// submit that works today.
// `id` may be a DISPLAY NAME (`landing.integratorMachine` accepts either an instance id or a
// pool name), which `live` cannot key on; the reader then falls back to `list` and takes a row
// whose `grantorName` matches, trimmed and case-insensitively, ONLY when exactly one does.

const PEER = 'ctm-integrator-3456';
// Scratch data dirs a real-store case creates — removed in `after`.
const tmpDirs = [];

/** A fake store exposing only the reader the module uses (`live`) style. */
function storeWith(rows) {
  const asked = [];
  return {
    asked,
    live: (id) => {
      asked.push(id);
      return Object.prototype.hasOwnProperty.call(rows, id) ? rows[id] : null;
    },
  };
}

describe('a live reach row gives the peer its kind', () => {
  test('a live kind:pool row for the integrator answers pool', () => {
    const store = storeWith({ [PEER]: { kind: reachLinks.KIND_POOL } });
    assert.deepEqual(integratorLinkKind({ id: PEER, deps: { getLinkStore: () => store } }), {
      kind: 'pool',
      reason: null,
      id: PEER,
      matchedBy: 'instance_id',
    });
    assert.deepEqual(store.asked, [PEER], 'the store is read for exactly the peer id');
  });

  test('a live kind:grant row for the integrator answers grant', () => {
    const store = storeWith({ [PEER]: { kind: reachLinks.KIND_GRANT } });
    assert.equal(integratorLinkKind({ id: PEER, deps: { getLinkStore: () => store } }).kind, 'grant');
  });

  test('a store object may be injected directly (`deps.linkStore`)', () => {
    const store = storeWith({ [PEER]: { kind: reachLinks.KIND_POOL } });
    assert.equal(integratorLinkKind({ id: PEER, deps: { linkStore: store } }).kind, 'pool');
  });

  test('the row is keyed by the peer INSTANCE id — a different id does not match it', () => {
    // The committed `landing.integrator` box id is NOT the store key; asking for it misses.
    const store = storeWith({ [PEER]: { kind: reachLinks.KIND_GRANT } });
    const miss = integratorLinkKind({ id: 'box-a', deps: { getLinkStore: () => store } });
    assert.equal(miss.kind, null);
    assert.equal(miss.reason, LINK_KIND_UNKNOWN.NO_ROW);
    assert.equal(store.asked[0], 'box-a', 'the id it was given is the id it read');
  });
});

// `landing.integratorMachine` legitimately
// holds an instance id OR a pool DISPLAY NAME, and the hub
// resolves the same pair the same way. `live` keys rows by
// `grantorInstanceId` only, so a display-name config missed the store and the narrowing sat inert.
// The reader now falls back to `list`, matching a UNIQUE trimmed case-insensitive `grantorName`.

/** A fake store in the reach-links SHAPE: rows key by `grantorInstanceId`, `list()` projects them. */
function nameStore(rows) {
  return {
    live: (id) => {
      const row = rows.find((r) => r.grantorInstanceId === id && r.live !== false);
      return row ? { kind: row.kind } : null;
    },
    list: () => rows,
  };
}

describe('`landing.integratorMachine` may be a DISPLAY NAME (resolved over `list()`)', () => {
  test('a unique display-name row gives the peer its kind, and the matched key is reported', () => {
    const store = nameStore([
      { grantorInstanceId: 'ctm-integrator-3456', grantorName: 'Integrator Box', kind: reachLinks.KIND_GRANT },
    ]);
    assert.deepEqual(integratorLinkKind({ id: 'Integrator Box', deps: { getLinkStore: () => store } }), {
      kind: 'grant',
      reason: null,
      id: 'Integrator Box',
      matchedBy: 'display_name',
    });
    // The name is matched TRIMMED and case-insensitively — the hub's own `_peerRow` rule.
    assert.equal(integratorLinkKind({ id: '  integrator box ', deps: { getLinkStore: () => store } }).kind, 'grant');
  });

  test('two live rows sharing the display name ⇒ name_ambiguous (never a dial at random)', () => {
    const store = nameStore([
      { grantorInstanceId: 'ctm-integrator-3456', grantorName: 'Integrator Box', kind: reachLinks.KIND_GRANT },
      { grantorInstanceId: 'ctm-integrator-9999', grantorName: ' integrator box', kind: reachLinks.KIND_POOL },
    ]);
    const out = integratorLinkKind({ id: 'Integrator Box', deps: { getLinkStore: () => store } });
    assert.equal(out.kind, null, 'an ambiguous name is no target — the walk proceeds');
    assert.equal(out.reason, LINK_KIND_UNKNOWN.NAME_AMBIGUOUS);
    assert.equal(out.matchedBy, null);
  });

  test('no `list()` reader, or one that throws, stays unknown and never throws', () => {
    const noList = { live: () => null };
    assert.deepEqual(integratorLinkKind({ id: 'Integrator Box', deps: { getLinkStore: () => noList } }), {
      kind: null,
      reason: LINK_KIND_UNKNOWN.NO_ROW,
      id: 'Integrator Box',
      matchedBy: null,
    });
    const throws = { live: () => null, list: () => { throw new Error('rows on fire'); } };
    const faulted = integratorLinkKind({ id: 'Integrator Box', deps: { getLinkStore: () => throws } });
    assert.equal(faulted.kind, null, 'a row-read fault is unknown, never a failed submit');
    assert.equal(faulted.reason, LINK_KIND_UNKNOWN.NO_ROW);
    // A row the store marks detached (`live:false`) is not a candidate — the same attach gate `live` applies.
    const detached = nameStore([
      { grantorInstanceId: 'ctm-integrator-3456', grantorName: 'Integrator Box', kind: reachLinks.KIND_GRANT, live: false },
    ]);
    assert.equal(integratorLinkKind({ id: 'Integrator Box', deps: { getLinkStore: () => detached } }).reason, LINK_KIND_UNKNOWN.NO_ROW);
  });
});

describe('unknown never fails the submit (every miss names its reason)', () => {
  test('no live row for the peer ⇒ no_row', () => {
    const store = storeWith({});
    assert.deepEqual(integratorLinkKind({ id: PEER, deps: { getLinkStore: () => store } }), {
      kind: null,
      reason: LINK_KIND_UNKNOWN.NO_ROW,
      id: PEER,
      matchedBy: null,
    });
  });

  test('the store answers null for the peer ⇒ no_row', () => {
    const store = { live: () => null };
    assert.equal(integratorLinkKind({ id: PEER, deps: { getLinkStore: () => store } }).reason, LINK_KIND_UNKNOWN.NO_ROW);
  });

  test('an absent store ⇒ no_store', () => {
    assert.deepEqual(integratorLinkKind({ id: PEER, deps: { getLinkStore: () => null } }), {
      kind: null,
      reason: LINK_KIND_UNKNOWN.NO_STORE,
      id: PEER,
      matchedBy: null,
    });
    // A store with no `live` reader is an absent store too.
    assert.equal(integratorLinkKind({ id: PEER, deps: { getLinkStore: () => ({}) } }).reason, LINK_KIND_UNKNOWN.NO_STORE);
  });

  test('a store that THROWS on read ⇒ store_threw', () => {
    const store = { live: () => { throw new Error('disk on fire'); } };
    assert.deepEqual(integratorLinkKind({ id: PEER, deps: { getLinkStore: () => store } }), {
      kind: null,
      reason: LINK_KIND_UNKNOWN.STORE_THREW,
      id: PEER,
      matchedBy: null,
    });
  });

  test('a store factory that THROWS ⇒ store_threw', () => {
    const deps = { getLinkStore: () => { throw new Error('no store module here'); } };
    assert.equal(integratorLinkKind({ id: PEER, deps }).reason, LINK_KIND_UNKNOWN.STORE_THREW);
  });

  test('a blank peer id ⇒ no_row, and the store is never consulted', () => {
    const store = storeWith({ [PEER]: { kind: reachLinks.KIND_POOL } });
    for (const id of ['', '   ', null, undefined]) {
      const out = integratorLinkKind({ id, deps: { getLinkStore: () => store } });
      assert.equal(out.kind, null);
      assert.equal(out.reason, LINK_KIND_UNKNOWN.NO_ROW);
    }
    assert.deepEqual(store.asked, [], 'nothing is asked of a store for an unnamed peer');
  });
});

describe('the reason set is closed, and `live()` is the reader (evidence)', () => {
  test('every reason is one of the four declared values', () => {
    assert.deepEqual(Object.values(LINK_KIND_UNKNOWN).sort(), ['name_ambiguous', 'no_row', 'no_store', 'store_threw']);
  });

  test('a REAL store: a created row is not live until attached, so live() answers null (no_row)', async () => {
    // Documents the reader's own contract. `live` (:623-633) walks `liveAttach`, a RAM-only map: a
    // row that is persisted but momentarily detached is NOT "reached over a link" right now, so the
    // lookup answers unknown and the ordered walk proceeds (never a false refusal).
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reach-link-kind-'));
    tmpDirs.push(dataDir);
    const store = reachLinks.createLinkStore({ dataDir });
    store.create({ grantorInstanceId: PEER, grantorName: 'Integrator Box', kind: reachLinks.KIND_POOL });
    await store.flush();
    // The row IS on the store's list, with its normalised kind …
    const row = store.list().find((link) => link.grantorInstanceId === PEER);
    assert.equal(row && row.kind, 'pool');
    // … but `live` — the reader reads — only answers while the link is attached.
    assert.equal(store.live(PEER), null, 'a detached row is not a live reach link');
    assert.equal(integratorLinkKind({ id: PEER, deps: { getLinkStore: () => store } }).reason, LINK_KIND_UNKNOWN.NO_ROW);
  });
});

// the `local` (same-host) carrier: its tag, its declaration order, and its refusals
// The carrier-selection logic
// itself is what is pinned here; the end-to-end forward lives in landing-forward-local.test.js.

describe('the local carrier: tag, declaration order and refusals', () => {
  let integratorRepo;
  let mirror;
  before(() => {
    integratorRepo = world.mkTmp('ctm-local-integrator-');
    mirror = world.mkTmp('ctm-local-mirror-');
    world.initRepo(integratorRepo);
    world.initRepo(mirror);
  });

  test('a local transport tags itself `local`, never `ssh` (it shares put/exec)', () => {
    const local = forward.localTransport({ repo: integratorRepo, cwd: mirror });
    assert.equal(local.carrier, 'local');
    // The duck type alone would read this as ssh (it has both put and exec); the carrier tag is read
    // FIRST, so the walk sees the local carrier the caller actually handed over.
    assert.deepEqual(forward.carriersFor(mirror, { transport: local }).map((c) => c.name), ['local']);
  });

  test('local is declared ONLY when landing.transport = local, and is ordered before pool', () => {
    assert.deepEqual(forward.carriersFor(mirror, {}).map((c) => c.name), [], 'an unconfigured clone declares no built carrier');
    world.runOk(mirror, ['config', 'landing.transport', 'local']);
    world.runOk(mirror, ['config', 'landing.integratorRepo', integratorRepo]);
    try {
      assert.deepEqual(forward.carriersFor(mirror, {}).map((c) => c.name), ['local']);
      // when local AND pool are both declared the ordered walk tries local FIRST. The pool
      // transport is injected so this needs no hub.
      world.runOk(mirror, ['config', 'landing.integratorMachine', 'ctm-integrator-3456']);
      try {
        assert.deepEqual(
          forward.carriersFor(mirror, { transports: { pool: { probe: async () => null } } }).map((c) => c.name),
          ['local', 'pool'],
        );
      } finally {
        world.runOk(mirror, ['config', '--unset', 'landing.integratorMachine']);
      }
    } finally {
      world.runOk(mirror, ['config', '--unset', 'landing.transport']);
      world.runOk(mirror, ['config', '--unset', 'landing.integratorRepo']);
    }
  });

  test('transportFor(local) builds the carrier; with no target it names the missing key', () => {
    assert.equal(forward.transportFor(mirror, { via: forward.LOCAL_TRANSPORT, integratorRepo }).carrier, 'local');
    assert.throws(
      () => forward.transportFor(mirror, { via: forward.LOCAL_TRANSPORT }),
      (error) => {
        assert.equal(error.code, 'integrator_unreachable');
        assert.deepEqual(error.missing, ['landing.integratorRepo']);
        return true;
      },
      'a local transport with no landing.integratorRepo names the ONE key to set',
    );
  });

  test('localTransport refuses a target that is not absolute, missing, or this box itself', () => {
    // The three refusal reasons `detail.reason` carries — each is a distinct operator mistake.
    assert.throws(
      () => forward.localTransport({ repo: 'relative/path', cwd: mirror }),
      (error) => error.code === 'integrator_unreachable' && error.detail.reason === 'not_absolute',
    );
    assert.throws(
      () => forward.localTransport({ repo: path.join(integratorRepo, 'nope'), cwd: mirror }),
      (error) => error.code === 'integrator_unreachable' && error.detail.reason === 'missing',
    );
    // This box's OWN checkout is the split brain forbids.
    assert.throws(
      () => forward.localTransport({ repo: mirror, cwd: mirror }),
      (error) => error.code === 'integrator_unreachable' && error.detail.reason === 'self',
    );
  });

  test('a local carrier cannot ride a GRANT link (the pool/peer rule)', () => {
    const [carrier] = forward.carriersFor(mirror, { via: forward.LOCAL_TRANSPORT, integratorRepo });
    assert.equal(carrier.canCarry({ linkKind: reachLinks.KIND_GRANT }), false);
    assert.equal(carrier.canCarry({ linkKind: reachLinks.KIND_POOL }), true);
  });
});

after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});
