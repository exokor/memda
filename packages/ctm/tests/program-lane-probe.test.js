'use strict';

// @test-inputs: ../lib/program/peer-handlers-lane.js ../lib/program/lane-machine-facts.js ../lib/program/peer-handlers.js ../lib/program/peer-transport.js ../lib/program/program-op-names.js ../lib/program/placement.js ../lib/remote-machine-proxy.js

// Remote-lane placement: `program.lane_probe` —
// the BOX half of "which box runs this lane".
//
// A box is asked about a repo by the HOME's
// `normalizeGitRemote(origin)` key, answers with the LOCAL CHECKOUT it holds for that key, and a key it
// does not hold answers `repos: []` — which `lib/program/placement.js` then filters `repo_missing`
// rather than placing a lane in a repo the box does not have.
//
// Tier: unit. The git repo is REAL (its origin URL is what `normalizeGitRemote` reads) but the spawn
// lives in tests/helpers/git-repo-fixture.js (tools/tier-placement-lint.js), and every other reader —
// the coding-agent probe, the host sample, the plugin report, the landing role, the test-slot dir — is
// injected, so nothing shells out to `claude`/`codex`, no port is opened and no database is touched.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { makeRepoTracker } = require('./helpers/git-repo-fixture');
const { normalizeGitRemote } = require('@memda/shared/git-remote-key');
const { laneProbeHandler, createLanePeerHandlers, pluginsBlock, PROBE_BUDGET_MS } = require('../lib/program/peer-handlers-lane');
const placement = require('../lib/program/placement');
const { PROGRAM_OPS } = require('../lib/program/program-op-names');
const { registerProgramOps } = require('../lib/program/peer-transport');
const { createProgramPeerHandlers } = require('../lib/program/peer-handlers');

const tracker = makeRepoTracker();
test.after(() => tracker.cleanup());

const SELF_INSTANCE = 'ctm-box-a-4567';
const TEMP_DIRS = [];
const tempDir = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
};
test.after(() => {
  for (const dir of TEMP_DIRS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* REPORT: best-effort temp cleanup */
    }
  }
});

/**
 * The probe's deps with EVERY reader injected: the coding-agent probe (would spawn), the host sample,
 * the plugin report (would HTTP the Memda port), the three landing readers (would run `land integrator
 * status`), and the broker directory (would read the real host's slots).
 */
function probeDeps(overrides = {}) {
  return {
    probeAll: async () => ({
      'claude-code': { reason: 'ok', signedIn: true },
      codex: { reason: 'ok', signedIn: true },
    }),
    hostSample: () => ({ cores: 10, load1: 1, memTotalBytes: 100, memUsedBytes: 20, tasks: { running: 1 } }),
    hostname: 'box-a.example',
    instanceIdentityAccess: { getCachedInstanceId: () => SELF_INSTANCE },
    machineSelfStore: { current: () => ({ displayName: 'box-a' }) },
    testSlotDir: tempDir('ctm-lane-probe-slots-'),
    collectLocalPluginReport: async () => ({ plugins: { configHash: 'cfg-a' } }),
    readRepoRole: async () => ({ role: 'integrator' }),
    transportNameOf: async () => 'pool',
    integratorMachineOf: async () => 'box-a',
    selfInstanceId: () => SELF_INSTANCE,
    listProjects: async () => [],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------------------------
// The repo the HOME asked about, matched through this box's own project rows
// ---------------------------------------------------------------------------------------------

test('the box answers the checkout it holds for the home\'s repo_remote_key', async () => {
  const remoteUrl = 'https://github.com/example/prog-one.git';
  const repo = tracker.make({ remoteUrl });
  const key = normalizeGitRemote(remoteUrl);

  const out = await laneProbeHandler(
    { program_id: 'prog-one', harness: 'claude-code', repo_remote_key: key, home_plugins_hash: 'cfg-a' },
    { machineInstanceId: SELF_INSTANCE, callerSessionId: 'sess-em' },
    probeDeps({ listProjects: async () => [{ path: repo.dir, gitRemoteKey: key }] }),
  );

  assert.equal(out.ok, true);
  assert.equal(out.machine.healthy, true);
  assert.deepEqual(out.machine.repos, [repo.dir]);
  // The box's own identity, not the hub's `''`.
  assert.equal(out.machine.id, SELF_INSTANCE);
  assert.equal(out.machine.instanceId, SELF_INSTANCE);
  assert.equal(out.machine.name, 'box-a');
  // The landing block, read for the RESOLVED checkout.
  assert.deepEqual(out.machine.landing, { role: 'integrator', transport: 'pool', integratorMachine: 'box-a' });
  assert.deepEqual(out.machine.plugins, { configHash: 'cfg-a', matchesHome: true });
  assert.equal(typeof out.machine.probedAt, 'number');
  // The harnesses block is the coding-agent probe's own shape.
  assert.deepEqual(out.machine.harnesses['claude-code'], { installed: true, authed: true });
  // The probe takes no test slot — it only READS the broker directory.
  assert.equal(out.machine.testSlots.free, out.machine.testSlots.capacity);
});

test('a key this box does not hold answers repos: [] and placeLane filters repo_missing', async () => {
  const repo = tracker.make({ remoteUrl: 'https://github.com/example/prog-one.git' });
  const held = normalizeGitRemote('https://github.com/example/prog-one.git');
  const asked = normalizeGitRemote('https://github.com/example/some-other-repo.git');

  const out = await laneProbeHandler(
    { program_id: 'prog-one', harness: 'claude-code', repo_remote_key: asked },
    {},
    probeDeps({ listProjects: async () => [{ path: repo.dir, gitRemoteKey: held }] }),
  );
  assert.equal(out.ok, true);
  assert.deepEqual(out.machine.repos, []);
  // No checkout resolved -> no repo to read a landing role from.
  assert.deepEqual(out.machine.landing, { role: 'none', transport: '', integratorMachine: '' });

  // The HOME's placement then refuses the box for filter 4 — never silently places a lane in a repo
  // this box does not have.
  const v1 = placement.placeLane({ machines: [out.machine], harness: 'claude-code', repoRoot: repo.dir });
  assert.equal(v1.chosen, null);
  assert.deepEqual(v1.filtered, [{ machine: SELF_INSTANCE, reason: 'repo_missing' }]);
  const v2 = placement.choosePlacement({ machines: [out.machine], localId: '', harness: 'claude-code', repoRoot: repo.dir });
  assert.equal(v2.chosen, null);
  assert.deepEqual(v2.filtered, [{ machine: SELF_INSTANCE, machine_name: 'box-a', reason: 'repo_missing' }]);
});

test('with no repo_remote_key the box claims no checkout (it is never asked to guess one)', async () => {
  const repo = tracker.make({ remoteUrl: 'https://github.com/example/prog-one.git' });
  const out = await laneProbeHandler(
    { program_id: 'prog-one', harness: 'claude-code' },
    {},
    probeDeps({ listProjects: async () => [{ path: repo.dir, gitRemoteKey: normalizeGitRemote('https://github.com/example/prog-one.git') }] }),
  );
  assert.equal(out.ok, true);
  assert.deepEqual(out.machine.repos, []);
});

// ---------------------------------------------------------------------------------------------
// The refusals the contract names
// ---------------------------------------------------------------------------------------------

test('a missing program_id or harness is invalid_request', async () => {
  const deps = probeDeps();
  const cases = [
    {},
    { harness: 'claude-code' },
    { program_id: 'prog-one' },
    { program_id: '', harness: 'claude-code' },
    { program_id: 'prog-one', harness: '   ' },
    null,
  ];
  for (const args of cases) {
    assert.deepEqual(await laneProbeHandler(args, {}, deps), { ok: false, error: { code: 'invalid_request' } }, JSON.stringify(args));
  }
});

test('a fact build that throws is probe_failed, never a rejected frame', async () => {
  const quiet = console.error;
  console.error = () => {};
  try {
    const out = await laneProbeHandler(
      { program_id: 'prog-one', harness: 'claude-code' },
      {},
      probeDeps({ laneMachineFacts: async () => { throw new Error('boom'); } }),
    );
    assert.deepEqual(out, { ok: false, error: { code: 'probe_failed' } });
  } finally {
    console.error = quiet;
  }
});

test('a fact build that returns a non-object is probe_failed', async () => {
  for (const value of [null, undefined, 'nope', 42]) {
    assert.deepEqual(
      await laneProbeHandler({ program_id: 'prog-one', harness: 'claude-code' }, {}, probeDeps({ laneMachineFacts: async () => value })),
      { ok: false, error: { code: 'probe_failed' } },
    );
  }
});

test('a fact build that never finishes is probe_failed inside the 4 s budget', async () => {
  assert.equal(PROBE_BUDGET_MS, 4000);
  // The build NEVER settles, so `probe_failed` can only come from the 4 s budget firing — a handler
  // that ignored the budget would leave this test hanging until the tier's own file guard stopped it.
  // No duration is budgeted here on purpose: a `assert.ok(elapsed >= N)` time assertion is what
  // tools/test-timing-lint.js TM-2 counts (a load-falsifiable verdict), and the causal proof above is
  // strictly stronger than a stopwatch.
  const out = await laneProbeHandler(
    { program_id: 'prog-one', harness: 'claude-code' },
    {},
    probeDeps({ laneMachineFacts: () => new Promise(() => {}) }),
  );
  assert.deepEqual(out, { ok: false, error: { code: 'probe_failed' } });
});

// ---------------------------------------------------------------------------------------------
// The plugins block and the handler map
// ---------------------------------------------------------------------------------------------

test('plugins: matchesHome is null whenever either side is unknown', () => {
  assert.deepEqual(pluginsBlock('cfg-a', 'cfg-a'), { configHash: 'cfg-a', matchesHome: true });
  assert.deepEqual(pluginsBlock('cfg-a', ' cfg-a '), { configHash: 'cfg-a', matchesHome: true });
  assert.deepEqual(pluginsBlock('cfg-a', 'cfg-b'), { configHash: 'cfg-a', matchesHome: false });
  assert.deepEqual(pluginsBlock('cfg-a', ''), { configHash: 'cfg-a', matchesHome: null });
  assert.deepEqual(pluginsBlock(null, 'cfg-a'), { configHash: null, matchesHome: null });
  assert.deepEqual(pluginsBlock(undefined, undefined), { configHash: null, matchesHome: null });
  assert.deepEqual(pluginsBlock('', ''), { configHash: null, matchesHome: null });
});

test('an unbuildable plugin report is an unknown hash, not a failed probe', async () => {
  const out = await laneProbeHandler(
    { program_id: 'prog-one', harness: 'claude-code', home_plugins_hash: 'cfg-a' },
    {},
    probeDeps({ collectLocalPluginReport: async () => { throw new Error('no report'); } }),
  );
  assert.equal(out.ok, true);
  assert.equal(out.machine.healthy, true);
  // The block is always present, but an unknown hash is NEVER read as a mismatch — placement excludes
  // only a positive `matchesHome === false` (lib/program/placement.js#pluginsFilterReason).
  assert.deepEqual(out.machine.plugins, { configHash: null, matchesHome: null });
  assert.equal(placement.choosePlacement({
    machines: [out.machine], localId: '', harness: 'claude-code',
  }).filtered.some((row) => row.reason === 'plugins_differ'), false);
});

test('the factory installs the probe, the launch and the lifecycle handler, and nothing about the probe writes', async () => {
  const handlers = createLanePeerHandlers(probeDeps());
  assert.deepEqual(Object.keys(handlers), ['program.lane_probe', 'program.lane_launch', 'program.lane_control']);
  // The lifecycle op is installed too, so this map carries the whole box half.
  assert.equal('program.lane_control' in handlers, true);
  const out = await handlers['program.lane_probe']({ program_id: 'prog-one', harness: 'codex-cli' }, {});
  assert.equal(out.ok, true);
  assert.equal(out.machine.harnesses['codex-cli'].installed, true);
});

// ---------------------------------------------------------------------------------------------
// The closed op set, and the empty-frame guard each lane handler answers with
// ---------------------------------------------------------------------------------------------

test('PROGRAM_OPS carries the three lane ops and registerProgramOps installs the probe + launch (and their relay forms)', async () => {
  for (const op of ['program.lane_probe', 'program.lane_launch', 'program.lane_control']) {
    assert.ok(PROGRAM_OPS.includes(op), `${op} is a named op`);
  }
  assert.equal(new Set(PROGRAM_OPS).size, PROGRAM_OPS.length, 'the set stays closed — no duplicates');

  const registered = new Map();
  registerProgramOps({ registerOp: (op, def) => registered.set(op, def) }, { handlers: createProgramPeerHandlers({}) });
  assert.ok(registered.has('program.lane_probe'));
  assert.ok(registered.has('relay.program.lane_probe'));
  assert.ok(registered.has('program.lane_launch'));
  assert.ok(registered.has('relay.program.lane_launch'));

  // The launch handler is installed, so an empty frame is answered by the handler's own guard.
  assert.deepEqual(await registered.get('program.lane_launch').run({}, {}),
    { ok: false, error: { code: 'invalid_request', message: 'delivery_id, ticket_id, program_id and home_instance_id are required.' } });
  // The lifecycle handler is installed too: an empty frame is answered by ITS guard (the three
  // required fields), never the transport's `op_not_ready`.
  assert.deepEqual(await registered.get('program.lane_control').run({}, {}),
    { ok: false, error: { code: 'invalid_request', message: 'delivery_id, ticket_id and action are required.' } });
});
