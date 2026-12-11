'use strict';

// The HUB reconciler — who to update, and what the send looks like on the wire.
//
//   -  the planner table covers every reason in FLEET_HUB_REASONS, one row each, in order, plus
//          "two eligible boxes ⇒ only the lower instanceId is `sending`" and "an attempt is
//          remembered for its target whatever the verdict".
//   -  serial: with two idle boxes behind, pass 1 sends to A only; while A is `applying` pass 2
//          sends nothing and B reads `another_box_updating`; once A is idle at the target the next
//          pass records A `updated` and sends to B.
//   -  the same target is never resent to a box after any verdict; a NEW hub commit is a new
//          target and is sent once the cooldown has passed (the cooldown clock is this test's clock too).
//   -  the bundle the hub builds from a real temp repo (`from..main`) verifies in a clone sitting
//          at `from`, and the POST the reconciler makes carries `?to=<target>` plus the peer headers.
//   -  zero enabled machines ⇒ zero fetch calls; a box whose status GET rejects reads
//          `unreachable` and is never sent anything.
//   -  `fleet-hub.json` survives a module reset: the attempt (and the cooldown stamp) is re-read.
//
// Nothing here touches the real repo, a real box or a socket: the hub repo is a temp git repo under
// os.tmpdir(), the boxes are an injected `fetchImpl`, and the clock is injected. Git calls go through
// execFileSync with sanitizedGitEnv() (a fixture `git init` must never wipe the real gitdir) and keep the
// host's /etc/gitconfig hook chain out of the fixture.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const fleetUpdate = require('../lib/fleet-update');
const fleetHub = require('../lib/fleet-hub');

const T0 = 1_700_000_000_000;
const THREE_HOURS = 3 * 60 * 60 * 1000;
const SHA_OLD = 'a'.repeat(40);
const TARGET = 'b'.repeat(40);
// The hub's OWN CTM instance id — the source a target's `fleet-updates`
// responsibility row must assign before this hub may bundle to it, and the source the hub's own local
// assignment must name before it leads at all.
const HUB_ID = 'hub-self';
const COORD_REV = 7;

/** The responsibilities the hub reads: an explicit `fleet-updates` row (or none at all). */
function authorityFor(assignee = HUB_ID, revision = COORD_REV) {
  return () => ({
    'memory-home': null,
    'fleet-updates': assignee ? { name: 'fleet-updates', assigneeInstanceId: assignee, revision, updatedAt: 0 } : null,
  });
}

let tmpRoot = '';
let hubDir = '';
let shaA = '';
let shaB = '';

/** The base env for every fixture git call — identity + HOME pinned to the temp tree. */
function baseGitEnv() {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'ctm test',
    GIT_AUTHOR_EMAIL: 'ctm-test@invalid',
    GIT_COMMITTER_NAME: 'ctm test',
    GIT_COMMITTER_EMAIL: 'ctm-test@invalid',
    HOME: tmpRoot,
  };
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: sanitizedGitEnv(baseGitEnv()) }).trim();
}

/** The hub's `runGit`: argv array, sanitized env, `{ code, stdout, stderr }` — never a throw. */
function hubGit(args, { cwd } = {}) {
  try {
    const stdout = execFileSync('git', args, { cwd, encoding: 'utf8', env: sanitizedGitEnv(baseGitEnv()) });
    return { code: 0, stdout, stderr: '' };
  } catch (error) {
    return {
      code: Number.isInteger(error.status) ? error.status : 1,
      stdout: String(error.stdout == null ? '' : error.stdout),
      stderr: String(error.stderr == null ? '' : error.stderr),
    };
  }
}

/** A machine row exactly as lib/machine-registry.js's `listMachines` shapes it. */
function machineRow(instanceId, extra = {}) {
  return { instanceId, url: `http://${instanceId}.test`, enabled: true, health: 'reachable', ...extra };
}

/** A box's `/api/fleet/status` body, at `head` = commit A and idle. */
function boxStatus(extra = {}) {
  return {
    channel: 'git',
    branch: 'main',
    head: shaA,
    runningSha: shaA,
    clean: true,
    guard: { blockingCount: 0 },
    state: 'idle',
    last: null,
    // The box's own status names the coordinator AUTHORIZED to send it bundles — this hub.
    coordinator: { name: 'fleet-updates', assigneeInstanceId: HUB_ID, revision: COORD_REV, updatedAt: 0 },
    ...extra,
  };
}

function emptyHubState() { return { inFlight: null, boxes: {} }; }

/**
 * The boxes, played by one injected fetch. GET → the status body for that box's host (so a test can
 * mutate `statuses` between passes); POST → `postStatus`/`postBody`. Every call is recorded.
 */
function makeFetch({ statuses = {}, postStatus = 202, postBody = {}, failStatus = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const method = String(options.method || 'GET').toUpperCase();
    let host = '';
    try { host = new URL(String(url)).hostname; } catch { host = ''; }
    const id = host.split('.')[0];
    calls.push({ method, url: String(url), headers: options.headers || {}, body: options.body });
    if (method === 'POST') {
      const status = typeof postStatus === 'function' ? postStatus(id) : postStatus;
      const body = typeof postBody === 'function' ? postBody(id) : postBody;
      return { ok: status >= 200 && status < 300, status, json: async () => body };
    }
    if (failStatus) throw new Error('ECONNREFUSED');
    const body = statuses[id];
    if (!body) return { ok: false, status: 502, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => body };
  };
  return { fetchImpl, calls };
}

function postCount(net) { return net.calls.filter((call) => call.method === 'POST').length; }

/** The reconciler options every test shares; only the deltas matter per test. */
function reconcileOpts({
  machines, dataDir, fetchImpl, now = () => T0, peerHeadersFor, runGit = hubGit,
  selfInstanceId = HUB_ID, responsibilities = authorityFor(), buildBundle,
  // The ADMITTED-target scope and its per-target predicate. Omitted keeps the
  // existing direct/integration contract; present — including [] — is the scope.
  ambientTargetIds, isAdmittedTarget,
} = {}) {
  return {
    db: null,
    fetchImpl,
    peerHeadersFor: peerHeadersFor || (() => ({ authorization: 'Bearer test-peer' })),
    repoRoot: hubDir,
    dataDir,
    now,
    runGit,
    selfInstanceId,
    responsibilities,
    ...(ambientTargetIds === undefined ? {} : { ambientTargetIds }),
    ...(isAdmittedTarget ? { isAdmittedTarget } : {}),
    ...(buildBundle ? { buildBundle } : {}),
    listMachines: () => ({ machines }),
  };
}

function makeDataDir(name) {
  const dir = path.join(tmpRoot, `data-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function readState(dataDir) {
  return JSON.parse(fs.readFileSync(fleetHub.hubStatePath(dataDir), 'utf8'));
}

/**
 * Pin hub `main` back to commit B and drop the memoized target. The tests that ADD commits move
 * `main` forward; every later test that means "the target is B" says so explicitly here
 * rather than depending on file order.
 */
function pinMain() {
  git(['reset', '--hard', shaB], hubDir);
  fleetUpdate._resetFleetUpdateStateForTests();
}

test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fleet-hub-'));
  hubDir = path.join(tmpRoot, 'hub');
  fs.mkdirSync(hubDir);
  git(['init'], hubDir);
  // `git init -b` is not on every git this host may carry; pin the branch by ref instead.
  git(['symbolic-ref', 'HEAD', 'refs/heads/main'], hubDir);
  fs.writeFileSync(path.join(hubDir, 'tracked.txt'), 'one\n');
  git(['add', 'tracked.txt'], hubDir);
  git(['commit', '-m', 'A'], hubDir);
  shaA = git(['rev-parse', 'HEAD'], hubDir);
  fs.writeFileSync(path.join(hubDir, 'tracked.txt'), 'two\n');
  git(['add', 'tracked.txt'], hubDir);
  git(['commit', '-m', 'B'], hubDir);
  shaB = git(['rev-parse', 'HEAD'], hubDir);
});

test.after(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

// ── the pure planner table ────────────────────────────────────────────────────────────────

test('the planner table covers every reason, in the documented order', () => {
  const ancestryTrue = () => new Map([['box-a', true]]);
  const rows = [
    {
      name: 'unreachable — the registry health is not reachable',
      reason: 'unreachable',
      send: null,
      build: () => ({ machines: [machineRow('box-a', { health: 'unreachable' })], statuses: new Map([['box-a', boxStatus()]]), ancestry: ancestryTrue(), hubState: emptyHubState() }),
    },
    {
      // No status at all ⇒ `behind` cannot be stated: the pure head fact is only known from a status.
      name: 'unreachable — the status GET failed (null)',
      reason: 'unreachable',
      send: null,
      behind: false,
      build: () => ({ machines: [machineRow('box-a')], statuses: new Map(), ancestry: new Map(), hubState: emptyHubState() }),
    },
    {
      name: 'not_git',
      reason: 'not_git',
      send: null,
      build: () => ({ machines: [machineRow('box-a')], statuses: new Map([['box-a', boxStatus({ channel: 'npm' })]]), ancestry: ancestryTrue(), hubState: emptyHubState() }),
    },
    {
      name: 'not_main',
      reason: 'not_main',
      send: null,
      build: () => ({ machines: [machineRow('box-a')], statuses: new Map([['box-a', boxStatus({ branch: 'dev' })]]), ancestry: ancestryTrue(), hubState: emptyHubState() }),
    },
    {
      // A box whose target tree carries `landing.publish` feeds itself from origin, so
      // the hub never bundles to it. Note this row is `behind` (its head is not the
      // hub target) yet is NOT eligible: `send` stays null and the reason is its own, checked BEFORE
      // `current`/`behind`.
      name: 'origin_sync — the box carries landing.publish and syncs itself',
      reason: 'origin_sync',
      send: null,
      build: () => ({
        machines: [machineRow('box-a')],
        statuses: new Map([['box-a', boxStatus({ originSync: { configured: true, follow: true, ahead: 0, behind: 0 } })]]),
        ancestry: ancestryTrue(),
        hubState: emptyHubState(),
      }),
    },
    {
      // The negative control for the row above: an `originSync` block that reports `configured:false`
      // (a box whose status route exists but whose tree has no `landing.publish`) is NOT self-syncing,
      // so the planner must fall through to the ordinary head-based reason.
      name: 'current — an originSync block that is not configured changes nothing',
      reason: 'current',
      send: null,
      behind: false,
      build: () => ({
        machines: [machineRow('box-a')],
        statuses: new Map([['box-a', boxStatus({ head: TARGET, runningSha: TARGET, originSync: { configured: false } })]]),
        ancestry: ancestryTrue(),
        hubState: emptyHubState(),
      }),
    },
    {
      // Correction 3: `current` is "at the target AND running it" — the running sha is what makes it so.
      name: 'current',
      reason: 'current',
      send: null,
      behind: false,
      build: () => ({ machines: [machineRow('box-a')], statuses: new Map([['box-a', boxStatus({ head: TARGET, runningSha: TARGET })]]), ancestry: ancestryTrue(), hubState: emptyHubState() }),
    },
    {
      // Correction 3: the target is on disk but the process still runs the OLD build (fleet-apply's
      // busy_timeout path). No bundle is owed — the box owes itself a restart — so it is not `current`,
      // but it is emphatically `behind` on the running sha.
      name: 'restart_pending — the target is on disk, not in the running process',
      reason: 'restart_pending',
      send: null,
      build: () => ({ machines: [machineRow('box-a')], statuses: new Map([['box-a', boxStatus({ head: TARGET, runningSha: shaA })]]), ancestry: ancestryTrue(), hubState: emptyHubState() }),
    },
    {
      name: 'dirty',
      reason: 'dirty',
      send: null,
      build: () => ({ machines: [machineRow('box-a')], statuses: new Map([['box-a', boxStatus({ clean: false })]]), ancestry: ancestryTrue(), hubState: emptyHubState() }),
    },
    {
      name: 'diverged',
      reason: 'diverged',
      send: null,
      build: () => ({ machines: [machineRow('box-a')], statuses: new Map([['box-a', boxStatus()]]), ancestry: new Map([['box-a', false]]), hubState: emptyHubState() }),
    },
    {
      name: 'updating — the box is mid-apply',
      reason: 'updating',
      send: null,
      build: () => ({ machines: [machineRow('box-a')], statuses: new Map([['box-a', boxStatus({ state: 'applying' })]]), ancestry: ancestryTrue(), hubState: emptyHubState() }),
    },
    {
      name: 'updating — this hub already has a send out to it',
      reason: 'updating',
      send: null,
      build: () => ({
        machines: [machineRow('box-a')],
        statuses: new Map([['box-a', boxStatus()]]),
        ancestry: ancestryTrue(),
        hubState: { inFlight: { instanceId: 'box-a', target: TARGET, sentAt: T0 }, boxes: {} },
      }),
    },
    {
      name: 'already_attempted',
      reason: 'already_attempted',
      send: null,
      build: () => ({
        machines: [machineRow('box-a')],
        statuses: new Map([['box-a', boxStatus()]]),
        ancestry: ancestryTrue(),
        hubState: { inFlight: null, boxes: { 'box-a': { lastSentAt: T0 - 5 * THREE_HOURS, attempts: { [TARGET]: { sentAt: T0 - 5 * THREE_HOURS, verdict: 'refused', reason: 'dirty' } } } } },
      }),
    },
    {
      name: 'cooldown',
      reason: 'cooldown',
      send: null,
      build: () => ({
        machines: [machineRow('box-a')],
        statuses: new Map([['box-a', boxStatus()]]),
        ancestry: ancestryTrue(),
        hubState: { inFlight: null, boxes: { 'box-a': { lastSentAt: T0 - 1000, attempts: {} } } },
      }),
    },
    {
      name: 'another_box_updating',
      reason: 'another_box_updating',
      send: null,
      build: () => ({
        machines: [machineRow('box-a')],
        statuses: new Map([['box-a', boxStatus()]]),
        ancestry: ancestryTrue(),
        hubState: { inFlight: { instanceId: 'box-other', target: TARGET, sentAt: T0 }, boxes: {} },
      }),
    },
    {
      name: 'busy — the box’s own restart guard is blocking',
      reason: 'busy',
      send: null,
      build: () => ({ machines: [machineRow('box-a')], statuses: new Map([['box-a', boxStatus({ guard: { blockingCount: 2 } })]]), ancestry: ancestryTrue(), hubState: emptyHubState() }),
    },
    {
      // Eligible — but it is not the one chosen, because a LOWER instanceId is also eligible. This is
      // the one row that shows `behind` surviving the planner's `sending` rewrite.
      name: 'behind',
      reason: 'behind',
      send: 'box-0',
      build: () => ({
        machines: [machineRow('box-0'), machineRow('box-a')],
        statuses: new Map([['box-0', boxStatus()], ['box-a', boxStatus()]]),
        ancestry: new Map([['box-0', true], ['box-a', true]]),
        hubState: emptyHubState(),
      }),
    },
  ];

  const seen = new Set();
  for (const row of rows) {
    const input = row.build();
    const plan = fleetHub.planFleetAction({ ...input, target: TARGET, now: T0 });
    assert.equal(plan.decisions.get('box-a').reason, row.reason, row.name);
    assert.equal(plan.send, row.send, `${row.name}: send`);
    assert.equal(plan.decisions.get('box-a').behind, row.behind === undefined ? true : row.behind, `${row.name}: behind is the pure head fact`);
    seen.add(row.reason);
  }
  // Completeness: the table names every reason the module can produce, and the list has no extra.
  assert.deepEqual(
    [...seen].sort(),
    fleetHub.FLEET_HUB_REASONS.filter((reason) => reason !== 'sending').sort(),
  );
});

test('two eligible boxes — only the lower instanceId is `sending`, the other stays `behind`', () => {
  const plan = fleetHub.planFleetAction({
    // Deliberately out of order: the choice is by ascending instanceId, not by input order.
    machines: [machineRow('box-b'), machineRow('box-a')],
    statuses: new Map([['box-a', boxStatus()], ['box-b', boxStatus()]]),
    ancestry: new Map([['box-a', true], ['box-b', true]]),
    target: TARGET,
    hubState: emptyHubState(),
    now: T0,
  });
  assert.equal(plan.send, 'box-a');
  assert.equal(plan.decisions.get('box-a').reason, 'sending');
  assert.equal(plan.decisions.get('box-b').reason, 'behind');
  assert.equal(plan.decisions.get('box-b').behind, true);
});

test('the planner ignores disabled rows entirely', () => {
  const plan = fleetHub.planFleetAction({
    machines: [machineRow('box-a', { enabled: false })],
    statuses: new Map([['box-a', boxStatus()]]),
    ancestry: new Map([['box-a', true]]),
    target: TARGET,
    hubState: emptyHubState(),
    now: T0,
  });
  assert.equal(plan.send, null);
  assert.equal(plan.decisions.size, 0);
});

test('an attempt is remembered for its target whatever the verdict', () => {
  for (const verdict of ['updated', 'rolled_back', 'refused', 'timeout', 'sent']) {
    const hubState = {
      inFlight: null,
      boxes: { 'box-a': { lastSentAt: T0 - 2 * THREE_HOURS, attempts: { [TARGET]: { sentAt: T0 - 2 * THREE_HOURS, verdict, reason: '' } } } },
    };
    const plan = fleetHub.planFleetAction({
      machines: [machineRow('box-a')],
      statuses: new Map([['box-a', boxStatus()]]),
      ancestry: new Map([['box-a', true]]),
      target: TARGET,
      hubState,
      now: T0,
    });
    assert.equal(plan.decisions.get('box-a').reason, 'already_attempted', verdict);
    assert.equal(plan.send, null, verdict);
  }
});

// ── serial, one box at a time ─────────────────────────────────────────────────────────────

test('two idle boxes behind update one at a time', async () => {
  fleetHub._resetFleetHubStateForTests();
  pinMain();
  const dataDir = makeDataDir('serial');
  const machines = [machineRow('box-a'), machineRow('box-b')];
  const statuses = { 'box-a': boxStatus(), 'box-b': boxStatus() };
  const net = makeFetch({ statuses });
  const opts = () => reconcileOpts({ machines, dataDir, fetchImpl: net.fetchImpl });

  // Pass 1 — both eligible, only the lower id is sent to.
  const r1 = await fleetHub.reconcileFleetOnce(opts());
  assert.equal(r1.target, shaB);
  assert.equal(r1.send, 'box-a');
  assert.equal(postCount(net), 1);
  assert.equal(net.calls.find((call) => call.method === 'POST').url, `http://box-a.test/api/fleet/bundle?to=${shaB}`);

  // Pass 2 — A is applying: nothing is sent, and B is told why (serial).
  statuses['box-a'] = boxStatus({ state: 'applying' });
  const r2 = await fleetHub.reconcileFleetOnce(opts());
  assert.equal(r2.send, null);
  assert.equal(r2.decisions.get('box-a').reason, 'updating');
  assert.equal(r2.decisions.get('box-b').reason, 'another_box_updating');
  assert.equal(postCount(net), 1, 'no second box starts while one is in flight');

  // Pass 3 — A is idle at the target: its verdict is recorded and the pool advances to B.
  statuses['box-a'] = boxStatus({ head: shaB, runningSha: shaB, state: 'idle' });
  const r3 = await fleetHub.reconcileFleetOnce(opts());
  assert.equal(r3.decisions.get('box-a').reason, 'current');
  assert.equal(r3.send, 'box-b');
  assert.equal(postCount(net), 2);
  const state = readState(dataDir);
  assert.equal(state.boxes['box-a'].attempts[shaB].verdict, 'updated');
  assert.equal(state.inFlight.instanceId, 'box-b');
});

// ── one attempt per target, and the 3 h cooldown ─────────────────────────────────

test('a refused target is never resent, and a new hub commit is a new target', async () => {
  fleetHub._resetFleetHubStateForTests();
  pinMain();
  const dataDir = makeDataDir('refused');
  const machines = [machineRow('box-a')];
  const statuses = { 'box-a': boxStatus() };
  // The FIRST bundle is refused (the box's own 409); the later, new-target send is accepted.
  let postAttempts = 0;
  const net = makeFetch({
    statuses,
    postStatus: () => (++postAttempts === 1 ? 409 : 202),
    postBody: { error: 'fleet_refused', reason: 'dirty' },
  });
  let clock = T0;
  const opts = () => reconcileOpts({ machines, dataDir, fetchImpl: net.fetchImpl, now: () => clock });

  const r1 = await fleetHub.reconcileFleetOnce(opts());
  assert.equal(r1.send, 'box-a');
  const state1 = readState(dataDir);
  assert.equal(state1.boxes['box-a'].attempts[shaB].verdict, 'refused');
  assert.equal(state1.boxes['box-a'].attempts[shaB].reason, 'dirty', 'the box’s own reason is recorded');
  assert.equal(state1.inFlight, null, 'a refusal ends the serial lock');

  // Same target, still inside the cooldown window: the remembered attempt wins (it is checked first).
  clock = T0 + 60 * 60 * 1000;
  const r2 = await fleetHub.reconcileFleetOnce(opts());
  assert.equal(r2.send, null);
  assert.equal(r2.decisions.get('box-a').reason, 'already_attempted');
  assert.equal(postCount(net), 1);

  // A new hub commit IS a new target — sent once the cooldown (measured from the hub's own clock
  // stamp) has passed.
  fs.writeFileSync(path.join(hubDir, 'tracked.txt'), 'three\n');
  git(['add', 'tracked.txt'], hubDir);
  git(['commit', '-m', 'C'], hubDir);
  const shaC = git(['rev-parse', 'HEAD'], hubDir);
  fleetUpdate._resetFleetUpdateStateForTests();

  clock = T0 + 60 * 60 * 1000 + 60 * 1000; // still inside the 3 h window opened by the last send
  const r3 = await fleetHub.reconcileFleetOnce(opts());
  assert.equal(r3.target, shaC);
  assert.equal(r3.send, null);
  assert.equal(r3.decisions.get('box-a').reason, 'cooldown');

  clock = T0 + THREE_HOURS + 1000; // 3 h after the last send
  const r4 = await fleetHub.reconcileFleetOnce(opts());
  assert.equal(r4.send, 'box-a');
  assert.equal(readState(dataDir).boxes['box-a'].attempts[shaC].verdict, 'sent');
});

test('a box sent at t is `cooldown` before t+3 h and sent the next target at t+3 h', async () => {
  fleetHub._resetFleetHubStateForTests();
  pinMain();
  const dataDir = makeDataDir('cooldown');
  const machines = [machineRow('box-a')];
  const statuses = { 'box-a': boxStatus() };
  const net = makeFetch({ statuses });
  let clock = T0;
  const opts = () => reconcileOpts({ machines, dataDir, fetchImpl: net.fetchImpl, now: () => clock });

  const r1 = await fleetHub.reconcileFleetOnce(opts());
  assert.equal(r1.send, 'box-a');
  assert.equal(net.calls.find((call) => call.method === 'POST').url, `http://box-a.test/api/fleet/bundle?to=${shaB}`);

  // A new hub commit, and the first box reports the update landed (verdict `updated`).
  fs.writeFileSync(path.join(hubDir, 'tracked.txt'), 'four\n');
  git(['add', 'tracked.txt'], hubDir);
  git(['commit', '-m', 'D'], hubDir);
  const shaD = git(['rev-parse', 'HEAD'], hubDir);
  fleetUpdate._resetFleetUpdateStateForTests();
  statuses['box-a'] = boxStatus({ last: { from: shaA, to: shaB, verdict: 'updated', reason: '', at: T0 } });

  clock = T0 + 60 * 1000;
  const r2 = await fleetHub.reconcileFleetOnce(opts());
  assert.equal(r2.target, shaD);
  assert.equal(r2.send, null);
  assert.equal(r2.decisions.get('box-a').reason, 'cooldown');
  assert.equal(postCount(net), 1, 'nothing was sent inside the window');

  clock = T0 + THREE_HOURS + 1000;
  const r3 = await fleetHub.reconcileFleetOnce(opts());
  assert.equal(r3.send, 'box-a');
  assert.equal(net.calls.filter((call) => call.method === 'POST').length, 2);
  assert.equal(net.calls.filter((call) => call.method === 'POST')[1].url, `http://box-a.test/api/fleet/bundle?to=${shaD}`);
});

// ── the bundle is real, and the POST carries the target + peer headers ────────────────────

test('the bundle verifies in a clone at `from`, and the POST carries ?to=<target> + peer headers', async () => {
  fleetHub._resetFleetHubStateForTests();
  pinMain();
  const cloneDir = path.join(tmpRoot, 'clone-bundle');
  git(['clone', '--quiet', hubDir, cloneDir], tmpRoot);
  git(['reset', '--hard', shaA], cloneDir);

  // The hub's own build: the range into a stream, RHS = the branch NAME.
  const bundle = await fleetHub.buildFleetBundle({ repoRoot: hubDir, from: shaA });
  assert.ok(Buffer.isBuffer(bundle) && bundle.length > 0, 'the build resolves a real bundle');
  const bundleFile = path.join(tmpRoot, 'A..B.bundle');
  fs.writeFileSync(bundleFile, bundle);
  const verify = git(['bundle', 'verify', bundleFile], cloneDir);
  assert.match(verify, /The bundle contains this ref/, verify);
  assert.ok(verify.includes(shaA), 'the bundle carries commit A as its PREREQUISITE — the box must hold it');
  // …and the box's own fetch step lands the target ref from it.
  git(['fetch', bundleFile, '+refs/heads/main:refs/fleet/incoming'], cloneDir);
  assert.equal(git(['rev-parse', 'refs/fleet/incoming'], cloneDir), shaB);

  // A cap smaller than the bundle is a refusal, not an allocation.
  await assert.rejects(
    () => fleetHub.buildFleetBundle({ repoRoot: hubDir, from: shaA, maxBytes: 8 }),
    (error) => error && error.code === 'too_large',
  );

  // And the reconciler POSTs exactly that bundle.
  const dataDir = makeDataDir('bundle-post');
  const net = makeFetch({ statuses: { 'box-a': boxStatus() } });
  const peerHeaders = { authorization: 'Bearer test-peer-token' };
  const result = await fleetHub.reconcileFleetOnce(reconcileOpts({
    machines: [machineRow('box-a')],
    dataDir,
    fetchImpl: net.fetchImpl,
    peerHeadersFor: () => peerHeaders,
  }));
  assert.equal(result.send, 'box-a');
  const post = net.calls.find((call) => call.method === 'POST');
  assert.equal(new URL(post.url).searchParams.get('to'), shaB);
  assert.equal(post.headers.authorization, 'Bearer test-peer-token');
  assert.equal(post.headers['content-type'], 'application/octet-stream');
  assert.ok(Buffer.isBuffer(post.body) && post.body.length > 0, 'the body is the raw bundle');
  const postedFile = path.join(tmpRoot, 'posted.bundle');
  fs.writeFileSync(postedFile, post.body);
  git(['reset', '--hard', shaA], cloneDir);
  assert.match(git(['bundle', 'verify', postedFile], cloneDir), /The bundle contains this ref/);
});

// ── no boxes, no network; an unreachable box is never sent to ─────────────────────────────

test('zero enabled machines costs zero fetches, and an unreachable box is never sent to', async () => {
  fleetHub._resetFleetHubStateForTests();
  pinMain();
  const dataDir = makeDataDir('zero');

  const idle = makeFetch({ statuses: {} });
  const r0 = await fleetHub.reconcileFleetOnce(reconcileOpts({
    machines: [machineRow('box-a', { enabled: false })],
    dataDir,
    fetchImpl: idle.fetchImpl,
  }));
  assert.equal(r0.target, shaB, 'the target is still resolved');
  assert.equal(r0.send, null);
  assert.equal(idle.calls.length, 0, 'zero enabled boxes ⇒ zero network work');

  const dead = makeFetch({ statuses: {}, failStatus: true });
  const r1 = await fleetHub.reconcileFleetOnce(reconcileOpts({
    machines: [machineRow('box-a')],
    dataDir,
    fetchImpl: dead.fetchImpl,
  }));
  assert.equal(r1.decisions.get('box-a').reason, 'unreachable');
  assert.equal(r1.send, null);
  assert.equal(dead.calls.filter((call) => call.method === 'GET').length, 1);
  assert.equal(postCount(dead), 0, 'nothing is ever POSTed to a box that did not answer');
});

// ── the hub state survives a process restart ──────────────────────────────────────────────

test('fleet-hub.json is 0600, survives a module reset, and is still remembered', async () => {
  fleetHub._resetFleetHubStateForTests();
  pinMain();
  const dataDir = makeDataDir('persist');
  const machines = [machineRow('box-a')];
  const statuses = { 'box-a': boxStatus() };
  const net = makeFetch({ statuses, postStatus: 409, postBody: { reason: 'dirty' } });

  await fleetHub.reconcileFleetOnce(reconcileOpts({ machines, dataDir, fetchImpl: net.fetchImpl }));
  assert.equal(fs.statSync(fleetHub.hubStatePath(dataDir)).mode & 0o777, 0o600);

  // A process restart: every module cache is gone.
  fleetHub._resetFleetHubStateForTests();
  fleetUpdate._resetFleetUpdateStateForTests();
  assert.equal(fleetHub.fleetRowFor('box-a'), null, 'no plan before the first pass of THIS process');

  const net2 = makeFetch({ statuses });
  const r2 = await fleetHub.reconcileFleetOnce(reconcileOpts({
    machines,
    dataDir,
    fetchImpl: net2.fetchImpl,
    now: () => T0 + 6 * 60 * 60 * 1000,
  }));
  assert.equal(r2.send, null);
  assert.equal(r2.decisions.get('box-a').reason, 'already_attempted', 'the attempt was re-read from disk');
  assert.equal(postCount(net2), 0);

  fleetUpdate._resetFleetUpdateStateForTests();
  const row = fleetHub.fleetRowFor('box-a');
  assert.equal(row.target, shaB);
  assert.equal(row.reason, 'already_attempted');
  assert.equal(row.behind, true);
  assert.equal(row.inFlight, false);
  assert.deepEqual(
    { target: row.lastVerdict.target, verdict: row.lastVerdict.verdict, reason: row.lastVerdict.reason },
    { target: shaB, verdict: 'refused', reason: 'dirty' },
  );
});

// ── the state file's own contract ────────────────────────────────────────────────────────────────

test('readHubState reads the honest empty state for a missing or corrupt file', async () => {
  fleetHub._resetFleetHubStateForTests();
  const missing = makeDataDir('missing');
  assert.deepEqual(await fleetHub.readHubState(missing), { inFlight: null, boxes: {} });
  assert.deepEqual(await fleetHub.readHubState(''), { inFlight: null, boxes: {} }, 'no data dir is a valid answer');

  const corrupt = makeDataDir('corrupt');
  fs.writeFileSync(fleetHub.hubStatePath(corrupt), '{ not json');
  assert.deepEqual(await fleetHub.readHubState(corrupt), { inFlight: null, boxes: {} });

  const roundTrip = makeDataDir('roundtrip');
  await fleetHub.writeHubState(roundTrip, {
    inFlight: { instanceId: 'box-a', target: shaB, sentAt: T0 },
    boxes: { 'box-a': { lastSentAt: T0, attempts: { [shaB]: { sentAt: T0, verdict: 'sent', reason: '' } } } },
  });
  assert.deepEqual(await fleetHub.readHubState(roundTrip), {
    inFlight: { instanceId: 'box-a', target: shaB, sentAt: T0 },
    boxes: { 'box-a': { lastSentAt: T0, attempts: { [shaB]: { sentAt: T0, verdict: 'sent', reason: '' } } } },
  });
});

test('fleetRowFor is null before any pass and for a box the last plan did not consider', () => {
  fleetHub._resetFleetHubStateForTests();
  assert.equal(fleetHub.fleetRowFor('box-a'), null);
  fleetHub.planFleetAction({ machines: [], statuses: new Map(), ancestry: new Map(), target: TARGET, hubState: emptyHubState(), now: T0 });
  assert.equal(fleetHub.fleetRowFor('box-a'), null);
});

test('fleetRowFor carries the box\'s head/runningSha/originSync for the card line', async () => {
  // The Machines API row (`lib/api/machines.js` reads `fleetRowFor`) must hand the card
  // the three fields the `origin_sync` presenter needs. The status is the box's own /api/fleet/status
  // body, reused verbatim — nothing here re-derives it.
  fleetHub._resetFleetHubStateForTests();
  pinMain();
  const dataDir = makeDataDir('origin-sync-row');
  const originSync = {
    configured: true, follow: true, ahead: 0, behind: 2,
    fetchedAt: '2026-10-31T00:00:00.000Z', lastSync: { verdict: 'pulled', at: '2026-10-30T23:00:00.000Z' },
  };
  const statuses = { 'box-a': boxStatus({ head: shaA, runningSha: shaA, originSync }) };
  const net = makeFetch({ statuses });

  const result = await fleetHub.reconcileFleetOnce(reconcileOpts({ machines: [machineRow('box-a')], dataDir, fetchImpl: net.fetchImpl }));
  assert.equal(result.decisions.get('box-a').reason, 'origin_sync');
  assert.equal(result.send, null, 'the hub never bundles to a self-syncing box');
  assert.equal(postCount(net), 0);

  const row = fleetHub.fleetRowFor('box-a');
  assert.equal(row.reason, 'origin_sync');
  assert.equal(row.head, shaA);
  assert.equal(row.runningSha, shaA);
  assert.deepEqual(row.originSync, originSync, 'the originSync block reaches the row verbatim');
});

// ── the four sent-state corrections ──────────────────────────────────────────────────────────────

/** The persisted hub state for "box-a was sent the target at `sentAt` and has not answered yet". */
function sentState(sentAt, target = shaB) {
  return {
    inFlight: { instanceId: 'box-a', target, sentAt },
    boxes: { 'box-a': { lastSentAt: sentAt, attempts: { [target]: { sentAt, verdict: 'sent', reason: '' } } } },
  };
}

test('correction 1: a box that still answers is never timed out — however long its apply takes', async () => {
  fleetHub._resetFleetHubStateForTests();
  pinMain();
  const machines = [machineRow('box-a'), machineRow('box-b')];

  // A send went out 2 h ago and the box is parked in fleet-apply's own `waiting_idle` (its idleMaxMs is
  // 24 h). The hub's 30 min timeout must NOT abandon a healthy apply — and must not let box-b advance
  // while box-a is still mid-apply.
  const dataDir = makeDataDir('inflight-waiting-idle');
  await fleetHub.writeHubState(dataDir, sentState(T0 - 2 * 60 * 60 * 1000));
  const statuses = { 'box-a': boxStatus({ state: 'waiting_idle' }), 'box-b': boxStatus() };
  const net = makeFetch({ statuses });
  const opts = (clock) => reconcileOpts({ machines, dataDir, fetchImpl: net.fetchImpl, now: () => clock });

  const r1 = await fleetHub.reconcileFleetOnce(opts(T0));
  assert.equal(r1.send, null);
  assert.equal(r1.decisions.get('box-a').reason, 'updating', 'a live mid-apply box is `updating`, not `timeout`');
  assert.equal(r1.decisions.get('box-b').reason, 'another_box_updating', 'nothing advances behind a live apply');
  assert.equal(postCount(net), 0);
  let state = readState(dataDir);
  assert.equal(state.inFlight.instanceId, 'box-a', 'a box that still answers keeps the serial lock');
  assert.equal(state.boxes['box-a'].attempts[shaB].verdict, 'sent', 'and its attempt is untouched');

  // 23 h in — still `waiting_idle`, still in flight (this is the case the old 30 min rule broke).
  const r2 = await fleetHub.reconcileFleetOnce(opts(T0 + 23 * 60 * 60 * 1000));
  assert.equal(r2.decisions.get('box-a').reason, 'updating');
  assert.equal(r2.decisions.get('box-b').reason, 'another_box_updating');
  assert.equal(readState(dataDir).inFlight.instanceId, 'box-a');

  // …and a box that has become UNREACHABLE past the timeout really is abandoned: silence is a stall.
  const deadDir = makeDataDir('inflight-dead');
  await fleetHub.writeHubState(deadDir, sentState(T0 - 31 * 60 * 1000));
  const dead = makeFetch({ statuses: {}, failStatus: true });
  const rDead = await fleetHub.reconcileFleetOnce(reconcileOpts({
    machines: [machineRow('box-a')], dataDir: deadDir, fetchImpl: dead.fetchImpl,
  }));
  assert.equal(rDead.decisions.get('box-a').reason, 'unreachable');
  const deadState = readState(deadDir);
  assert.equal(deadState.inFlight, null, 'a silent box past the timeout releases the lock');
  assert.equal(deadState.boxes['box-a'].attempts[shaB].verdict, 'timeout');

  // An IDLE box with no matching `last.to` — the helper died without a verdict — is the other stall.
  const idleDir = makeDataDir('inflight-idle-no-verdict');
  await fleetHub.writeHubState(idleDir, sentState(T0 - 31 * 60 * 1000));
  const idleNet = makeFetch({ statuses: { 'box-a': boxStatus() } }); // idle, last === null
  const rIdle = await fleetHub.reconcileFleetOnce(reconcileOpts({
    machines: [machineRow('box-a')], dataDir: idleDir, fetchImpl: idleNet.fetchImpl,
  }));
  assert.equal(postCount(idleNet), 0);
  const idleState = readState(idleDir);
  assert.equal(idleState.inFlight, null);
  assert.equal(idleState.boxes['box-a'].attempts[shaB].verdict, 'timeout');
  assert.equal(rIdle.decisions.get('box-a').reason, 'already_attempted', 'the spent attempt is still remembered');

  // Inside the window an idle box that simply has not reported yet is left alone.
  const earlyDir = makeDataDir('inflight-idle-early');
  await fleetHub.writeHubState(earlyDir, sentState(T0 - 60 * 1000));
  const earlyNet = makeFetch({ statuses: { 'box-a': boxStatus() } });
  await fleetHub.reconcileFleetOnce(reconcileOpts({
    machines: [machineRow('box-a')], dataDir: earlyDir, fetchImpl: earlyNet.fetchImpl,
  }));
  assert.equal(readState(earlyDir).inFlight.instanceId, 'box-a', 'inside the window the send stays in flight');
});

test('correction 2: only the hub leads — a dev tag or a box that has taken a fleet update sends nothing', async () => {
  fleetHub._resetFleetHubStateForTests();
  pinMain();
  const machines = [machineRow('box-a')];
  const statuses = { 'box-a': boxStatus() };

  // (a) A /ctm-dev instance — its DB may be a `--refresh` copy of the primary's, so it must never dial.
  const devDir = makeDataDir('follower-dev');
  const devNet = makeFetch({ statuses });
  const rDev = await fleetHub.reconcileFleetOnce({
    ...reconcileOpts({ machines, dataDir: devDir, fetchImpl: devNet.fetchImpl }),
    env: { CTM_INSTANCE_TAG: 'dev-3999' },
  });
  assert.equal(rDev.follower, true);
  assert.equal(rDev.send, null);
  assert.equal(rDev.decisions.size, 0);
  assert.equal(devNet.calls.length, 0, 'a dev instance makes ZERO calls — not even a status read');
  assert.equal(fs.existsSync(fleetHub.hubStatePath(devDir)), false, 'and records nothing');

  // (b) a box that has itself taken a fleet update but has NO explicit local `fleet-updates`
  // assignment does not lead — the historical receipt is not authority.
  const followerDir = makeDataDir('follower-box');
  await fleetUpdate.writeFleetState(followerDir, {
    state: 'idle',
    last: { from: shaA, to: shaB, verdict: 'updated', reason: '', at: T0 },
  });
  const boxNet = makeFetch({ statuses });
  const rBox = await fleetHub.reconcileFleetOnce({
    ...reconcileOpts({ machines, dataDir: followerDir, fetchImpl: boxNet.fetchImpl, responsibilities: authorityFor(null) }),
    env: {},
  });
  assert.equal(rBox.send, null);
  assert.equal(boxNet.calls.length, 0, 'an unassigned box dials nobody');

  // (c) Neither ⇒ a normal pass (and the primary, which never sets the tag, is a leader).
  const leadDir = makeDataDir('leader');
  const leadNet = makeFetch({ statuses });
  const rLead = await fleetHub.reconcileFleetOnce({
    ...reconcileOpts({ machines, dataDir: leadDir, fetchImpl: leadNet.fetchImpl }),
    env: {},
  });
  assert.equal(rLead.follower, undefined, 'a leader is not a follower');
  assert.equal(rLead.send, 'box-a');
  assert.equal(postCount(leadNet), 1);

  // The predicate itself, both ways (leadership needs the explicit local assignment).
  const lead = { selfInstanceId: HUB_ID, responsibilities: authorityFor() };
  assert.equal(await fleetHub.isFleetLeader({ dataDir: leadDir, env: {}, ...lead }), true);
  assert.equal(await fleetHub.isFleetLeader({ dataDir: leadDir, env: { CTM_INSTANCE_TAG: '' }, ...lead }), true, 'an unset tag is the primary');
  assert.equal(await fleetHub.isFleetLeader({ dataDir: makeDataDir('leader-primary'), env: { CTM_INSTANCE_TAG: 'primary' }, ...lead }), true);
  assert.equal(await fleetHub.isFleetLeader({ dataDir: makeDataDir('leader-dev'), env: { CTM_INSTANCE_TAG: 'dev-3456' }, ...lead }), false);
  assert.equal(await fleetHub.isFleetLeader({ dataDir: followerDir, env: {}, ...lead }), true, 'the old receipt is not authority — the explicit assignment is');
  assert.equal(await fleetHub.isFleetLeader({ dataDir: makeDataDir('leader-missing'), env: {}, ...lead }), true, 'no box state at all still leads when assigned');
});

test('correction 4: a hub `main` that moved under the pass is not sent — the attempt is not burned', async () => {
  fleetHub._resetFleetHubStateForTests();
  pinMain();
  const dataDir = makeDataDir('ref-race');
  const machines = [machineRow('box-a')];
  const net = makeFetch({ statuses: { 'box-a': boxStatus() } });
  const shaC = 'c'.repeat(40);

  // `readHubTarget` memoizes for 15 s, so step 1 still reports B while `refs/heads/main` has moved to C.
  // A bundle built now would carry the wrong tip and the box would refuse it (tip !== to).
  const runGit = async (args) => (args[0] === 'rev-parse'
    ? { code: 0, stdout: `${shaC}\n`, stderr: '' }
    : { code: 0, stdout: '', stderr: '' });
  const r = await fleetHub.reconcileFleetOnce(reconcileOpts({ machines, dataDir, fetchImpl: net.fetchImpl, runGit }));
  assert.equal(r.target, shaB, 'the pass still reports the target it planned for');
  assert.equal(r.send, null, 'nothing is sent against a moved ref');
  assert.equal(r.decisions.get('box-a').reason, 'behind');
  assert.equal(postCount(net), 0, 'no bundle was built or posted');
  const state = await fleetHub.readHubState(dataDir);
  assert.deepEqual(state, { inFlight: null, boxes: {} }, 'nothing was recorded: no attempt, no cooldown stamp');

  // Control: the same setup with a ref that really is the target does send (the check is not vacuous).
  const dataDir2 = makeDataDir('ref-race-control');
  const net2 = makeFetch({ statuses: { 'box-a': boxStatus() } });
  const r2 = await fleetHub.reconcileFleetOnce(reconcileOpts({ machines, dataDir: dataDir2, fetchImpl: net2.fetchImpl }));
  assert.equal(r2.send, 'box-a');
  assert.equal(postCount(net2), 1);

  // …and one pass later, with the memoized target refreshed, the moved ref IS the new target.
  fs.writeFileSync(path.join(hubDir, 'tracked.txt'), 'five\n');
  git(['add', 'tracked.txt'], hubDir);
  git(['commit', '-m', 'E'], hubDir);
  const shaE = git(['rev-parse', 'HEAD'], hubDir);
  fleetUpdate._resetFleetUpdateStateForTests();
  const dataDir3 = makeDataDir('ref-race-next');
  const net3 = makeFetch({ statuses: { 'box-a': boxStatus() } });
  const r3 = await fleetHub.reconcileFleetOnce(reconcileOpts({ machines, dataDir: dataDir3, fetchImpl: net3.fetchImpl }));
  assert.equal(r3.target, shaE);
  assert.equal(r3.send, 'box-a');
  assert.equal(net3.calls.find((call) => call.method === 'POST').url, `http://box-a.test/api/fleet/bundle?to=${shaE}`);
  pinMain();
});

// ── target-owned update authority ───────────────────────────────────────────

/** The value of one header on a recorded fetch call, case-insensitively. */
function headerOf(call, name) {
  const key = Object.keys(call.headers || {}).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : call.headers[key];
}

test('a self accessor that throws or returns garbage never leads and never throws', async () => {
  const rows = authorityFor();
  assert.equal(await fleetHub.isFleetLeader({ env: {}, selfInstanceId: () => { throw new Error('unminted identity'); }, responsibilities: rows }), false);
  assert.equal(await fleetHub.isFleetLeader({ env: {}, selfInstanceId: () => 42, responsibilities: rows }), false);
  assert.equal(await fleetHub.isFleetLeader({ env: {}, selfInstanceId: '   ', responsibilities: rows }), false, 'a padded id is not an identity');
  assert.equal(await fleetHub.isFleetLeader({ env: {}, selfInstanceId: HUB_ID, responsibilities: () => { throw new Error('facade down'); } }), false, 'a throwing responsibilities getter is unassigned, not a crash');
});

test('isFleetLeader requires an explicit local fleet-updates assignment to this machine', async () => {
  const dataDir = makeDataDir('leader-assignment');
  // The historical receipt: this box HAS taken a fleet update before.
  await fleetUpdate.writeFleetState(dataDir, { state: 'idle', last: { from: shaA, to: shaB, verdict: 'updated', reason: '', at: T0 } });
  const at = (assignee, revision = COORD_REV, env = {}) => fleetHub.isFleetLeader({
    dataDir, env, selfInstanceId: HUB_ID, responsibilities: authorityFor(assignee, revision),
  });

  assert.equal(await at(HUB_ID), true, 'the explicit local assignment IS the authority (the old receipt neither grants nor blocks it)');
  assert.equal(await at(HUB_ID, COORD_REV, { CTM_INSTANCE_TAG: 'dev-3456' }), false, 'a dev instance never leads');
  assert.equal(await at(null), false, 'unassigned never leads — never inferred from a blank env or the old receipt');
  assert.equal(await at('other-hub'), false, 'an assignment to another machine is not this machine leading');
  assert.equal(await at(HUB_ID, 0), false, 'a non-positive revision is not a valid assignment');
  assert.equal(await fleetHub.isFleetLeader({
    dataDir, env: {}, selfInstanceId: () => HUB_ID, responsibilities: authorityFor()(),
  }), true, 'a self accessor and an injected responsibilities OBJECT are both accepted');
  assert.equal(
    await fleetHub.isFleetLeader({
      dataDir: makeDataDir('leader-assignment-fresh'), env: {}, selfInstanceId: HUB_ID, responsibilities: authorityFor(null),
    }),
    false,
    'no fleet state at all is still not a licence to lead',
  );
});

test('an unassigned hub reads no target, dials no box and records nothing', async () => {
  fleetHub._resetFleetHubStateForTests();
  pinMain();
  fleetUpdate._resetFleetUpdateStateForTests(); // so a target read would really shell out
  const dataDir = makeDataDir('unassigned-hub');
  const net = makeFetch({ statuses: { 'box-a': boxStatus() } });
  let gitCalls = 0;
  const result = await fleetHub.reconcileFleetOnce(reconcileOpts({
    machines: [machineRow('box-a')],
    dataDir,
    fetchImpl: net.fetchImpl,
    responsibilities: authorityFor(null),
    runGit: async (args, options) => { gitCalls += 1; return hubGit(args, options); },
  }));
  assert.equal(result.send, null);
  assert.equal(net.calls.length, 0, 'not even a status read');
  assert.equal(gitCalls, 0, 'the authority check precedes the git target read');
  assert.equal(fs.existsSync(fleetHub.hubStatePath(dataDir)), false, 'nothing was persisted — no attempt, no cooldown');
});

test('a target authorized to another hub is refused by name, with no build and no POST', async () => {
  fleetHub._resetFleetHubStateForTests();
  pinMain();
  for (const [label, coordinator] of [
    ['no coordinator row', null],
    ['another hub', { name: 'fleet-updates', assigneeInstanceId: 'other-hub', revision: COORD_REV, updatedAt: 0 }],
  ]) {
    const dataDir = makeDataDir(`target-${label.replace(/\W+/g, '-')}`);
    const net = makeFetch({ statuses: { 'box-a': boxStatus({ coordinator }) } });
    let builds = 0;
    const result = await fleetHub.reconcileFleetOnce(reconcileOpts({
      machines: [machineRow('box-a')],
      dataDir,
      fetchImpl: net.fetchImpl,
      buildBundle: async () => { builds += 1; return Buffer.from('bundle'); },
    }));
    assert.equal(result.send, null, label);
    assert.equal(builds, 0, `${label}: no bundle was built`);
    assert.equal(postCount(net), 0, `${label}: nothing was POSTed`);
    assert.match(String(result.decisions.get('box-a').reason), /unauthor|coordinator|mismatch|assignment/i, `${label}: the refusal is named`);
    assert.equal(fs.existsSync(fleetHub.hubStatePath(dataDir)), false, `${label}: no attempt, no cooldown`);
  }
});

test('the bundle POST carries the target\'s EXACT coordinator revision from its status', async () => {
  fleetHub._resetFleetHubStateForTests();
  pinMain();
  const dataDir = makeDataDir('revision-check');
  const net = makeFetch({
    statuses: { 'box-a': boxStatus({ coordinator: { name: 'fleet-updates', assigneeInstanceId: HUB_ID, revision: 42, updatedAt: 0 } }) },
  });
  const result = await fleetHub.reconcileFleetOnce(reconcileOpts({ machines: [machineRow('box-a')], dataDir, fetchImpl: net.fetchImpl }));
  assert.equal(result.send, 'box-a');
  const post = net.calls.find((call) => call.method === 'POST');
  assert.equal(new URL(post.url).searchParams.get('to'), shaB);
  assert.equal(String(headerOf(post, 'x-ctm-fleet-coordinator-revision')), '42', 'the exact revision the box reported');
});

test('an assignment revoked during the awaited state PERSIST stops the POST and is recorded as source_refused', async () => {
  fleetHub._resetFleetHubStateForTests();
  pinMain();
  const dataDir = makeDataDir('revoke-persist');
  const net = makeFetch({ statuses: { 'box-a': boxStatus() } });
  const result = await fleetHub.reconcileFleetOnce(reconcileOpts({
    machines: [machineRow('box-a')],
    dataDir,
    fetchImpl: net.fetchImpl,
    // The revocation lands AFTER the one attempt was written to disk — the third async window, and the
    // only one that cannot be undone: the state file is the signal, so this does not depend on how many
    // times the authority probe happens to be called.
    responsibilities: () => (fs.existsSync(fleetHub.hubStatePath(dataDir)) ? authorityFor(null)() : authorityFor()()),
  }));
  assert.equal(result.send, null, 'nothing was put on the wire');
  assert.match(String(result.decisions.get('box-a').reason), /source/i, 'the refusal is named');
  assert.equal(postCount(net), 0, 'no bundle was POSTed');
  const state = await fleetHub.readHubState(dataDir);
  assert.equal(state.inFlight, null, 'no send is left in flight');
  assert.equal(state.boxes['box-a'].attempts[shaB].verdict, 'refused', 'the spent attempt is recorded honestly');
  assert.equal(state.boxes['box-a'].attempts[shaB].reason, 'source_refused');
});

test('an assignment revoked during the awaited bundle BUILD stops the POST and spends no attempt', async () => {
  fleetHub._resetFleetHubStateForTests();
  pinMain();
  const dataDir = makeDataDir('revoke-build');
  const net = makeFetch({ statuses: { 'box-a': boxStatus() } });
  let revoked = false;
  let builds = 0;
  const result = await fleetHub.reconcileFleetOnce(reconcileOpts({
    machines: [machineRow('box-a')],
    dataDir,
    fetchImpl: net.fetchImpl,
    responsibilities: () => (revoked ? authorityFor(null)() : authorityFor()()),
    // The revocation lands INSIDE the awaited build — the one async window a pre-build check cannot see.
    buildBundle: async () => { builds += 1; revoked = true; return Buffer.from('bundle'); },
  }));
  assert.equal(builds, 1, 'the bundle really was built before the revocation');
  assert.equal(result.send, null, 'the pass reports no send');
  assert.match(String(result.decisions.get('box-a').reason), /unauthor|coordinator|mismatch|assignment|source/i, 'the stand-down is named');
  assert.equal(postCount(net), 0, 'nothing was POSTed');
  assert.deepEqual(await fleetHub.readHubState(dataDir), { inFlight: null, boxes: {} }, 'no attempt and no cooldown were spent');
});

test('an assignment revoked while the pass awaits the box stops the build, the POST and the attempt', async () => {
  fleetHub._resetFleetHubStateForTests();
  pinMain();
  const dataDir = makeDataDir('revoke');
  const net = makeFetch({ statuses: { 'box-a': boxStatus() } });
  let revoked = false;
  let builds = 0;
  const result = await fleetHub.reconcileFleetOnce(reconcileOpts({
    machines: [machineRow('box-a')],
    dataDir,
    // The revocation happens INSIDE the awaited status read, so the pre-fetch check cannot see it: the
    // hub must re-check its own authority before it writes anything.
    fetchImpl: async (url, options) => { revoked = true; return net.fetchImpl(url, options); },
    responsibilities: () => (revoked ? authorityFor(null)() : authorityFor()()),
    buildBundle: async () => { builds += 1; return Buffer.from('bundle'); },
  }));
  assert.equal(result.send, null, 'a revoked local source writes nothing');
  assert.equal(result.decisions.size, 0, 'a pass that stood down before planning publishes no plan at all');
  assert.equal(builds, 0);
  assert.equal(postCount(net), 0);
  assert.equal(fs.existsSync(fleetHub.hubStatePath(dataDir)), false, 'no attempt and no cooldown stamp were spent');
});

// ── the reconciler is AMBIENT work, scoped to the ADMITTED peer set ───────────────────────
// Admission is an ADDITION to the authority fences, never a substitute, and a scope that disappears while a
// target is being processed stops the next network call without claiming a success.

test('an explicit [] scope performs ZERO network work even with an authorized, behind box', async () => {
  fleetHub._resetFleetHubStateForTests();
  pinMain();
  const dataDir = makeDataDir('empty-scope');
  const net = makeFetch({ statuses: { 'box-a': boxStatus() } });
  let builds = 0;
  const result = await fleetHub.reconcileFleetOnce(reconcileOpts({
    machines: [machineRow('box-a')],
    dataDir,
    fetchImpl: net.fetchImpl,
    ambientTargetIds: [],
    isAdmittedTarget: () => false,
    buildBundle: async () => { builds += 1; return Buffer.from('bundle'); },
  }));
  assert.equal(result.send, null);
  assert.deepEqual([...result.decisions.keys()], [], 'an empty scope considers no box at all');
  assert.equal(net.calls.length, 0, 'no status read and no bundle POST');
  assert.equal(builds, 0);
});

test('a scoped reconciler dials ONLY the admitted box (the other behind box is never read)', async () => {
  fleetHub._resetFleetHubStateForTests();
  pinMain();
  const dataDir = makeDataDir('scoped');
  const net = makeFetch({ statuses: { 'box-a': boxStatus(), 'box-b': boxStatus() } });
  const result = await fleetHub.reconcileFleetOnce(reconcileOpts({
    machines: [machineRow('box-a'), machineRow('box-b')],
    dataDir,
    fetchImpl: net.fetchImpl,
    ambientTargetIds: ['box-a'],
    isAdmittedTarget: (id) => id === 'box-a',
  }));
  const hosts = [...new Set(net.calls.map((call) => new URL(call.url).hostname))];
  assert.deepEqual(hosts, ['box-a.test'], 'only the admitted box is dialled');
  assert.equal(result.send, 'box-a', 'the one admitted box is the one updated');
  assert.equal(postCount(net), 1, 'exactly one bundle POST');
  assert.equal(result.decisions.has('box-b'), false, 'the unadmitted box is not even planned against');
});

test('an admission revoked while the pass awaits the box stops the POST, with no fabricated success', async () => {
  fleetHub._resetFleetHubStateForTests();
  pinMain();
  const dataDir = makeDataDir('admission-revoke');
  const net = makeFetch({ statuses: { 'box-a': boxStatus() } });
  let admitted = true;
  let builds = 0;
  const result = await fleetHub.reconcileFleetOnce(reconcileOpts({
    machines: [machineRow('box-a')],
    dataDir,
    // The revocation lands INSIDE the awaited status read: the scope was resolved (and the pre-read
    // check passed) while `box-a` was still admitted, so only the send-time fence can stop it.
    fetchImpl: async (url, options) => {
      const response = await net.fetchImpl(url, options);
      if (String(options.method || 'GET').toUpperCase() === 'GET') admitted = false;
      return response;
    },
    ambientTargetIds: ['box-a'],
    isAdmittedTarget: () => admitted,
    buildBundle: async () => { builds += 1; return Buffer.from('bundle'); },
  }));
  assert.equal(result.send, null, 'no bundle was sent');
  assert.equal(postCount(net), 0, 'and nothing was POSTed');
  assert.equal(builds, 0, 'the admission fence precedes the build, so no work was spent');
  assert.equal(result.decisions.get('box-a')?.reason, 'population_not_admitted', 'the skip is NAMED, never a fabricated `updated`/`sending`');
  assert.deepEqual((await fleetHub.readHubState(dataDir)).boxes, {}, 'no attempt and no cooldown were spent');
});

// ── the box's own memory evidence reaches the Machines row ──────────────────────────────────
test('fleetRowFor passes the box\'s memory_runtime through verbatim, null when absent', async () => {
  fleetHub._resetFleetHubStateForTests();
  pinMain();
  const dataDir = makeDataDir('memory-runtime-row');
  const memoryRuntime = {
    ctm: {
      schema: 1, pid: 21, started_at: '2026-11-08T00:00:00.000Z', boot_sha: shaA,
      capabilities: { broker_policy: 1, attempt_schema: 1 },
    },
    memda: {
      schema: 1, pid: 22, started_at: '2026-11-08T00:00:01.000Z', boot_sha: shaA,
      capabilities: { capture_policy: 2, recall_policy: 2, usage_schema: null, context_state_policy: null },
    },
  };
  const originSync = { configured: true, follow: true, ahead: 0, behind: 0, fetchedAt: null, lastSync: null };
  const net = makeFetch({ statuses: { 'box-a': boxStatus({ originSync, memory_runtime: memoryRuntime }) } });
  const result = await fleetHub.reconcileFleetOnce(reconcileOpts({ machines: [machineRow('box-a')], dataDir, fetchImpl: net.fetchImpl }));
  assert.equal(result.decisions.get('box-a').reason, 'origin_sync');
  assert.equal(postCount(net), 0, 'no bundle is built or sent for this case');

  const row = fleetHub.fleetRowFor('box-a');
  assert.equal(row.memory_runtime, memoryRuntime, 'the box answered it: passed through, never re-derived');
  assert.equal(row.runningSha, shaA, 'runningSha keeps its own injected-boot meaning');
  assert.equal(row.head, shaA);
  assert.deepEqual(row.originSync, originSync);
});

test('a box that answered no memory_runtime (or did not answer) reads null', async () => {
  fleetHub._resetFleetHubStateForTests();
  pinMain();
  const dataDir = makeDataDir('memory-runtime-absent');
  const net = makeFetch({ statuses: { 'box-a': boxStatus({ originSync: { configured: true, follow: true } }) } });
  await fleetHub.reconcileFleetOnce(reconcileOpts({ machines: [machineRow('box-a')], dataDir, fetchImpl: net.fetchImpl }));
  assert.equal(fleetHub.fleetRowFor('box-a').memory_runtime, null,
    'an older box that does not report memory stays unknown — never inferred from head/runningSha');
  assert.equal(fleetHub.fleetRowFor('box-b'), null, 'a box the last plan did not consider has no row');
});
