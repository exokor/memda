'use strict';

// @test-inputs: ../lib/program/lane-placement-pool.js ../lib/program/placement.js ../lib/program/remote-lanes-flag.js ../lib/program/lane-placement-wiring.js

// Remote-lane placement
// the HOME half of "which box runs this lane".
//
//   * `lib/program/placement.js#choosePlacement` — the v2 decision rule over N machines: the local box
//     wins unless it is overloaded, a NAMED machine is the only candidate, a failed probe is a NAMED
//     refusal (`unreachable` + its `probe_code`).
//   * `lib/program/lane-placement-pool.js#probeCandidates` / `#machinesFor` — one PARALLEL probe per
//     candidate (5 s), and the rule for when a probe is spent at all: a healthy, un-named local
//     box costs ZERO probes.
//   * `lib/program/remote-lanes-flag.js` — the kill switch (`CTM_PROGRAM_REMOTE_LANES=0`).
//
// Tier: unit. Every function here is pure or handed its own sender; no port is opened, no child is
// spawned and no database is touched.

const assert = require('node:assert/strict');
const test = require('node:test');

const placement = require('../lib/program/placement');
const pool = require('../lib/program/lane-placement-pool');
const { remoteLanesEnabled } = require('../lib/program/remote-lanes-flag');

const { PLACEMENT_WEIGHTS_V2, isOverloaded, choosePlacement } = placement;

// A path string the caller hands in as `repoRoot` and the machine claims through `repos` — filter 4
// stays satisfied without a real checkout on disk.
const REPO = '/repo/prog-one';
const LOCAL_ID = ''; // the hub
const LOCAL_INSTANCE = 'ctm-hub-4567';

/** A healthy claude-code box. `id: ''` + `instanceId` is the LOCAL candidate's shape. */
function machine(overrides = {}) {
  return {
    id: '',
    instanceId: LOCAL_INSTANCE,
    name: 'hub',
    healthy: true,
    harnesses: {
      'claude-code': { installed: true, authed: true },
      'codex-cli': { installed: true, authed: true },
    },
    repos: [REPO],
    sample: { cores: 10, load1: 0.3, memTotalBytes: 100, memUsedBytes: 30, tasks: { running: 0 } },
    ...overrides,
  };
}

/** A probed remote row — `remote: true` and an integrator landing block, so both filters pass. */
function remote(id, overrides = {}) {
  return machine({
    id,
    instanceId: `${id}-inst`,
    name: id,
    remote: true,
    landing: { role: 'integrator', transport: '', integratorMachine: id },
    ...overrides,
  });
}

const CANDIDATES = [
  { instanceId: 'box-a', name: 'box-a' },
  { instanceId: 'box-b', name: 'box-b' },
];

/** A weighted sum of 0.05-ish terms never lands on an exact double — compare with slack. */
function close(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `expected ${actual} to be within 1e-9 of ${expected}`);
}

/** A `sendToMachine` spy that answers `{ok:true, result:{ok:true, machine}}` for every call. */
function okSender(machineFor) {
  const calls = [];
  const send = async (req) => {
    calls.push(req);
    const row = typeof machineFor === 'function' ? machineFor(req) : { id: req.machineInstanceId, name: req.machineInstanceId };
    return { ok: true, result: { ok: true, machine: row } };
  };
  send.calls = calls;
  return send;
}

// ---------------------------------------------------------------------------------------------
// A hot local box hands the lane to the best feasible, non-overloaded remote
// ---------------------------------------------------------------------------------------------

test('local overloaded (load1/cores 9.5) -> the feasible remote wins, reason local_overloaded', () => {
  const local = machine({ sample: { cores: 10, load1: 95, memTotalBytes: 100, memUsedBytes: 30, tasks: { running: 0 } } });
  const boxA = remote('box-a', {
    sample: { cores: 100, load1: 19, memTotalBytes: 100, memUsedBytes: 50, tasks: { running: 2 } },
    testSlots: { capacity: 10, free: 6 },
  });
  const boxB = remote('box-b', { harnesses: { 'claude-code': { installed: true, authed: false } } });

  const out = choosePlacement({ machines: [local, boxA, boxB], localId: LOCAL_ID, harness: 'claude-code', repoRoot: REPO });

  assert.equal(out.chosen, 'box-a');
  assert.equal(out.reason, 'local_overloaded');
  // The unauthenticated box is a NAMED refusal, and it is the reason the caller can act on first.
  assert.deepEqual(out.filtered, [{ machine: 'box-b', machine_name: 'box-b', reason: 'harness_unauthed' }]);
  assert.equal(out.weights_version, 2);
  assert.deepEqual(out.weights, PLACEMENT_WEIGHTS_V2);

  // The local box is overloaded, so its own row says so — and A's load ratio is the 0.19 the case names.
  const localProbe = out.probes.find((row) => row.machine === LOCAL_ID);
  assert.equal(localProbe.ok, true);
  assert.equal(localProbe.overloaded, true);
  close(localProbe.score, 0.425); // 0 + 0.25*0.7 + 0.15*1 + 0.2*0.5
  const aProbe = out.probes.find((row) => row.machine === 'box-a');
  assert.equal(aProbe.ok, true);
  assert.equal(aProbe.overloaded, false);
  close(aProbe.score, 0.6815); // 0.4*0.81 + 0.25*0.5 + 0.15*0.75 + 0.2*0.6
  const bProbe = out.probes.find((row) => row.machine === 'box-b');
  assert.equal(bProbe.ok, false);
  assert.equal(bProbe.code, 'harness_unauthed');
  assert.equal('score' in bProbe, false); // an unfiltered machine is never scored
});

// ---------------------------------------------------------------------------------------------
// A healthy local box wins, and `machinesFor` spends ZERO probes
// ---------------------------------------------------------------------------------------------

test('local at 0.3 keeps the lane (reason local)', () => {
  const local = machine();
  const idle = remote('box-a', { sample: { cores: 100, load1: 0, memTotalBytes: 100, memUsedBytes: 0, tasks: { running: 0 } } });
  const out = choosePlacement({ machines: [local, idle], localId: LOCAL_ID, harness: 'claude-code', repoRoot: REPO });
  assert.equal(out.chosen, LOCAL_ID);
  assert.equal(out.reason, 'local');
  assert.deepEqual(out.filtered, []);
});

test('machinesFor sends zero probes for an un-named, un-overloaded local box', async () => {
  const local = machine();
  const send = okSender();
  const list = await pool.machinesFor(
    { local, requested: '', localOverloaded: false, candidates: CANDIDATES },
    { sendToMachine: send },
  );
  assert.deepEqual(list, [local]);
  assert.equal(send.calls.length, 0);
});

test('a requested name that IS this box also costs zero probes', async () => {
  const local = machine();
  const send = okSender();
  for (const requested of ['hub', LOCAL_INSTANCE]) {
    const list = await pool.machinesFor({ local, requested, localOverloaded: false, candidates: CANDIDATES }, { sendToMachine: send });
    assert.deepEqual(list, [local]);
  }
  assert.equal(send.calls.length, 0);
});

test('an overloaded local box DOES probe, and the local row stays first', async () => {
  const local = machine();
  const send = okSender();
  const list = await pool.machinesFor(
    { local, requested: '', localOverloaded: true, candidates: CANDIDATES },
    { sendToMachine: send },
  );
  assert.equal(send.calls.length, 2);
  assert.equal(list.length, 3);
  assert.equal(list[0], local);
  assert.deepEqual(list.slice(1).map((row) => row.id), ['box-a', 'box-b']);
  assert.equal(list[1].remote, true);
});

test('a requested non-local name probes, and a missing local row yields probes only', async () => {
  const local = machine();
  const send = okSender();
  const named = await pool.machinesFor(
    { local, requested: 'box-a', localOverloaded: false, candidates: CANDIDATES },
    { sendToMachine: send },
  );
  assert.equal(send.calls.length, 2);
  assert.deepEqual(named.map((row) => row.id), [LOCAL_ID, 'box-a', 'box-b']);

  const noLocal = await pool.machinesFor(
    { local: null, requested: 'box-a', localOverloaded: false, candidates: CANDIDATES },
    { sendToMachine: send },
  );
  assert.deepEqual(noLocal.map((row) => row.id), ['box-a', 'box-b']);
});

// ---------------------------------------------------------------------------------------------
// A named machine whose probe failed is a NAMED refusal, never a silent drop
// ---------------------------------------------------------------------------------------------

test('a failed probe becomes an unreachable refusal carrying its probe_code', async () => {
  const local = machine();
  const send = async (req) => ({ ok: false, code: 'machine_unreachable', message: 'timed out', retryable: true });
  const list = await pool.machinesFor(
    { local, requested: 'box-a', localOverloaded: false, candidates: [{ instanceId: 'box-a', name: 'box-a' }] },
    { sendToMachine: send },
  );
  assert.equal(list.length, 2);
  assert.deepEqual(list[1], {
    id: 'box-a', instanceId: 'box-a', name: 'box-a', remote: true, healthy: false, probe_code: 'machine_unreachable',
  });

  const out = choosePlacement({ machines: list, localId: LOCAL_ID, requested: 'box-a', harness: 'claude-code', repoRoot: REPO });
  assert.equal(out.chosen, null);
  assert.equal(out.reason, 'named');
  assert.deepEqual(out.filtered, [{ machine: 'box-a', machine_name: 'box-a', reason: 'unreachable', probe_code: 'machine_unreachable' }]);
  assert.deepEqual(out.scores, []);
});

// ---------------------------------------------------------------------------------------------
// The overload predicate
// ---------------------------------------------------------------------------------------------

test('no free test slot is overloaded, as is load1/cores >= 1.0', () => {
  assert.equal(isOverloaded(machine({ testSlots: { capacity: 15, free: 0 } })), true);
  assert.equal(isOverloaded(machine({ sample: { cores: 10, load1: 10 } })), true);
  assert.equal(isOverloaded(machine({ sample: { cores: 10, load1: 9.5 } })), false);
  assert.equal(isOverloaded(machine({ testSlots: { capacity: 15, free: 1 } })), false);
  // An unread fact is never read as a hot one.
  assert.equal(isOverloaded(machine({ sample: null })), false);
  assert.equal(isOverloaded({}), false);
  assert.equal(isOverloaded(null), false);
});

// ---------------------------------------------------------------------------------------------
// The decision records its probes and its weight version
// ---------------------------------------------------------------------------------------------

test('choosePlacement records one probe row per machine and weights_version 2', () => {
  const local = machine();
  const machines = [local, remote('box-a'), remote('box-b')];
  const out = choosePlacement({ machines, localId: LOCAL_ID, harness: 'claude-code', repoRoot: REPO });
  assert.equal(out.weights_version, 2);
  assert.equal(out.probes.length, 3);
  assert.deepEqual(out.probes.map((row) => row.machine), ['', 'box-a', 'box-b']);
  for (const row of out.probes) {
    assert.deepEqual(Object.keys(row).sort(), ['machine', 'ok', 'overloaded', 'score']);
  }
  // The same 3 machines, judged by v1, keep v1's weights — the frozen contract is untouched.
  const v1 = placement.placeLane({ machines, harness: 'claude-code', repoRoot: REPO });
  assert.deepEqual(v1.weights, placement.PLACEMENT_WEIGHTS);
});

test('an all-filtered machine set chooses nothing and reports best_feasible', () => {
  const out = choosePlacement({
    machines: [remote('box-a', { harnesses: {} })],
    localId: LOCAL_ID,
    harness: 'claude-code',
    repoRoot: REPO,
  });
  assert.equal(out.chosen, null);
  assert.equal(out.reason, 'best_feasible');
  // v2's refusal row (unlike v1's) carries the display name beside the id.
  assert.deepEqual(out.filtered, [{ machine: 'box-a', machine_name: 'box-a', reason: 'harness_missing' }]);
});

// ---------------------------------------------------------------------------------------------
// probeCandidates — one PARALLEL probe per candidate, and both failure spellings
// ---------------------------------------------------------------------------------------------

test('probeCandidates sends one well-formed program.lane_probe per candidate, in parallel', async () => {
  let live = 0;
  let maxLive = 0;
  const calls = [];
  const send = async (req) => {
    calls.push(req);
    live += 1;
    maxLive = Math.max(maxLive, live);
    await new Promise((resolve) => setImmediate(resolve));
    live -= 1;
    return { ok: true, result: { ok: true, machine: { id: req.machineInstanceId, name: req.machineInstanceId } } };
  };
  const rows = await pool.probeCandidates({
    programId: 'prog-one',
    harness: 'claude-code',
    repoRemoteKey: 'github.com/example/prog-one',
    homePluginsHash: 'h1',
    callerSessionId: 'sess-em',
    machines: CANDIDATES,
  }, { sendToMachine: send });

  assert.equal(maxLive, 2, 'both probes are in flight at once');
  assert.deepEqual(rows.map((row) => row.id), ['box-a', 'box-b']);
  assert.deepEqual(calls, CANDIDATES.map((candidate) => ({
    machineInstanceId: candidate.instanceId,
    callerSessionId: 'sess-em',
    op: 'program.lane_probe',
    args: {
      program_id: 'prog-one',
      harness: 'claude-code',
      repo_remote_key: 'github.com/example/prog-one',
      home_plugins_hash: 'h1',
    },
    deadlineMs: 5000,
  })));
  assert.equal(pool.PROBE_DEADLINE_MS, 5000);
});

test('probeCandidates: deps override the caller session and the deadline', async () => {
  const calls = [];
  const send = async (req) => {
    calls.push(req);
    return { ok: true, result: { ok: true, machine: { id: 'box-a' } } };
  };
  await pool.probeCandidates({ machines: [CANDIDATES[0]], callerSessionId: 'from-input' }, { sendToMachine: send, callerSessionId: 'from-deps', deadlineMs: 1234 });
  await pool.probeCandidates({ machines: [CANDIDATES[0]] }, { sendToMachine: send, deadlineMs: 0 });
  assert.equal(calls[0].callerSessionId, 'from-deps');
  assert.equal(calls[0].deadlineMs, 1234);
  assert.equal(calls[1].deadlineMs, 5000); // 0 is not a deadline — the 5 s default applies
  assert.equal(calls[1].callerSessionId, '');
});

test('probeCandidates: no candidates is a no-op, never a send', async () => {
  const send = okSender();
  assert.deepEqual(await pool.probeCandidates({ machines: [] }, { sendToMachine: send }), []);
  assert.deepEqual(await pool.probeCandidates({}, { sendToMachine: send }), []);
  assert.equal(send.calls.length, 0);
});

test('probeCandidates: the transport failure, the op refusal and a reject are all failed rows', async () => {
  const rows = await pool.probeCandidates({
    machines: [{ instanceId: 'a', name: 'A' }, { instanceId: 'b', name: 'B' }, { instanceId: 'c', name: 'C' }, { instanceId: 'd', name: 'D' }],
  }, {
    sendToMachine: async (req) => {
      switch (req.machineInstanceId) {
        case 'a': return { ok: false, code: 'machine_unreachable', message: 'no answer', retryable: true };
        case 'b': return { ok: true, result: { ok: false, error: { code: 'probe_failed' } } };
        case 'c': return { ok: true, result: { ok: true } }; // answered, but with no machine block
        default: throw new Error('socket closed');
      }
    },
  });
  assert.deepEqual(rows, [
    { id: 'a', instanceId: 'a', name: 'A', remote: true, healthy: false, probe_code: 'machine_unreachable' },
    { id: 'b', instanceId: 'b', name: 'B', remote: true, healthy: false, probe_code: 'probe_failed' },
    { id: 'c', instanceId: 'c', name: 'C', remote: true, healthy: false, probe_code: 'probe_failed' },
    { id: 'd', instanceId: 'd', name: 'D', remote: true, healthy: false, probe_code: 'op_failed' },
  ]);
});

test('probeCandidates: a missing handler answers op_not_ready, which is a failed row', async () => {
  const rows = await pool.probeCandidates({ machines: [CANDIDATES[0]] }, {
    // `hub-bridge.js#runLocalOp` wraps the transport's own `{ok:false, code}`; the op's `op_not_ready`
    // value arrives inside an ok frame exactly as the transport delivers it.
    sendToMachine: async () => ({ ok: true, result: { ok: false, error: { code: 'op_not_ready' } } }),
  });
  assert.equal(rows[0].probe_code, 'op_not_ready');
  assert.equal(rows[0].healthy, false);
});

test('probeRow keeps the box answer and back-fills only what the answer lacks', () => {
  const candidate = { instanceId: 'box-a', name: 'Box A' };
  // The box's own facts win.
  assert.deepEqual(
    pool.probeRow({ ok: true, result: { ok: true, machine: { id: 'ctm-box-a-4567', instanceId: 'ctm-box-a-4567', name: 'box-a', healthy: true } } }, candidate),
    { id: 'ctm-box-a-4567', instanceId: 'ctm-box-a-4567', name: 'box-a', healthy: true, remote: true },
  );
  // An answer with no identity still yields a row the caller can name.
  assert.deepEqual(
    pool.probeRow({ ok: true, result: { ok: true, machine: { healthy: true } } }, candidate),
    { healthy: true, id: 'box-a', instanceId: 'box-a', name: 'Box A', remote: true },
  );
  // A failure with no code is still a named failure.
  assert.deepEqual(pool.probeRow(null, candidate), { id: 'box-a', instanceId: 'box-a', name: 'Box A', remote: true, healthy: false, probe_code: 'op_failed' });
  assert.deepEqual(pool.probeRow({ ok: false }, {}), { id: '', remote: true, healthy: false, probe_code: 'op_failed' });
});

// ---------------------------------------------------------------------------------------------
// The kill switch
// ---------------------------------------------------------------------------------------------

test('remoteLanesEnabled: on unless CTM_PROGRAM_REMOTE_LANES is exactly "0"', () => {
  assert.equal(remoteLanesEnabled({}), true);
  assert.equal(remoteLanesEnabled({ CTM_PROGRAM_REMOTE_LANES: '1' }), true);
  assert.equal(remoteLanesEnabled({ CTM_PROGRAM_REMOTE_LANES: '' }), true);
  assert.equal(remoteLanesEnabled({ CTM_PROGRAM_REMOTE_LANES: 'off' }), true);
  assert.equal(remoteLanesEnabled({ CTM_PROGRAM_REMOTE_LANES: '0' }), false);
  assert.equal(typeof remoteLanesEnabled(), 'boolean'); // the default argument reads process.env
});

// ---------------------------------------------------------------------------------------------
// The HOME's placement WIRING (`lib/program/lane-placement-wiring.js`), the piece that turns
// server state `S` into `deps.machines`. Only the seamed, database-free half is here: the kill switch,
// the folder-lane short circuit and the identity reader. The probe path over a registry is covered by
// `tests/program-lane-probe.test.js` and `tests-integration/program-remote-lane.test.js`.
// ---------------------------------------------------------------------------------------------

const wiring = require('../lib/program/lane-placement-wiring');

/** A sender that FAILS the test if a probe is ever spent — the "zero probes" proof, with no registry. */
function forbiddenSender() {
  return () => {
    throw new Error('a probe must never be spent on this path');
  };
}

test('the kill switch makes the home answer its OWN row alone, and spends no probe', async () => {
  const deps = wiring.buildRemoteLaneDeps({
    env: { CTM_PROGRAM_REMOTE_LANES: '0' },
    programLaneProbeSender: forbiddenSender(),
  });
  const rows = await deps.machines({ repoRoot: REPO, requested: 'box-a' });
  assert.equal(rows.length, 1, 'a named remote is not a candidate while the switch is off');
  assert.equal(rows[0].id, '', 'the surviving row is the LOCAL one (id "")');
});

test('a folder lane (no repo_root) is local-only, and spends no probe', async () => {
  const deps = wiring.buildRemoteLaneDeps({ programLaneProbeSender: forbiddenSender() });
  const rows = await deps.machines({ repoRoot: '', requested: 'box-a' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, '');
});

test('selfInstanceId prefers the hub bridge, then the instance-identity accessor, then ""', () => {
  assert.equal(
    wiring.selfInstanceIdOf({ hubBridge: { selfIdentity: () => ({ instanceId: 'ctm-hub-1' }) } }),
    'ctm-hub-1',
  );
  assert.equal(
    wiring.selfInstanceIdOf({ _instanceIdentityAccess: { getCachedInstanceId: () => 'ctm-hub-2' } }),
    'ctm-hub-2',
  );
  // A bridge that throws falls through to the accessor rather than failing the request path.
  assert.equal(
    wiring.selfInstanceIdOf({
      hubBridge: { selfIdentity: () => { throw new Error('not booted'); } },
      _instanceIdentityAccess: { getCachedInstanceId: () => 'ctm-hub-3' },
    }),
    'ctm-hub-3',
  );
  assert.equal(wiring.selfInstanceIdOf({}), '', 'no identity wired yet is "", never an error');
  assert.equal(wiring.selfInstanceIdOf(undefined), '');
});

test('poolCandidates degrades to [] with no registry, and localFactsDeps is local-only', () => {
  assert.deepEqual(wiring.poolCandidates({}), [], 'a hub with no machine registry has no remote candidates');
  assert.deepEqual(wiring.poolCandidates(null), []);
  assert.equal(wiring.localFactsDeps({}).localOnly, true, 'the hub skips the remote-only filters');
});

