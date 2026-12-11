'use strict';

// The program peer transport (lib/program/peer-transport.js) and the op registry it installs.
//
//   The direct path names the target machine and returns its result; the relay path (a machine
//          that is NOT a connected hub) puts `relay.<op>` on the wire — proven against the REAL
//          lib/hub-bridge-box.js lane below, and against the RELAYABLE_OPS append; every
//          error-code mapping, plus the local refusals (flag off, op not allowed).
//   A frame whose callerSessionId is not mirrored from the calling machine is refused
//          `caller_session_not_on_machine` by the REAL hub dispatch (lib/hub-bridge.js) and
//          arrives as `caller_not_verified` — and NOTHING ran.
//   CTM_PROGRAM_POOL=0 -> nothing is sent (`program_pool_disabled`); the peer side of the
//          same flag is the lane's own `op_unknown`, which maps to `peer_without_program_pool`.
//
// No server, no port, no db: every transport is injected, and the two hub-lane tests drive the real
// dispatcher with a recorded `send` (the harness tests/hub-bridge.test.js uses).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const hubBridge = require('../lib/hub-bridge');
const { programPoolEnabled } = require('../lib/program/pool-flag');
const {
  PROGRAM_OPS,
  PEER_DEADLINE_MS,
  mapPeerError,
  registerProgramOps,
  sendToMachine,
} = require('../lib/program/peer-transport');

/** A recording stand-in for lib/hub-bridge-box.js's `call` (the injected dep). */
function fakeBox(answer) {
  const calls = [];
  return {
    calls,
    box: {
      call: async (request) => {
        calls.push(request);
        return typeof answer === 'function' ? answer(request) : answer;
      },
    },
  };
}

/** One `hub-bridge-request` frame, as lib/hub-bridge-box.js `_send` mints it. */
function requestFrame(overrides = {}) {
  return {
    type: 'hub-bridge-request',
    v: 1,
    rid: 'rid-1',
    callerSessionId: 'caller-session-1',
    op: 'program.join',
    args: {},
    deadlineMs: PEER_DEADLINE_MS,
    ...overrides,
  };
}

/**
 * The REAL hub lane (lib/hub-bridge.js `handleRequest`) behind the `hubBridgeBox.call` seam: the
 * frame travels the same dispatcher a hub runs, and its reply frame is unwrapped back into the
 * `{ok,result|error}` envelope the box's own `call()` resolves with (lib/hub-bridge-box.js
 * `noteResponse`).
 */
function laneAdapter(owner) {
  hubBridge._resetForTests();
  hubBridge.configure({
    selfIdentity: () => ({ instanceId: 'hub-a', displayName: 'Hub A' }),
    getMirrorSessionMachine: owner,
    now: () => 1,
  });
  const frames = [];
  return {
    frames,
    box: {
      call: async ({ machine, callerSessionId, op, args, deadlineMs }) => {
        const sent = await hubBridge.handleRequest(
          { machineInstanceId: String(machine || ''), machineName: String(machine || '') },
          requestFrame({ callerSessionId, op, args, deadlineMs }),
          (frame) => frames.push(frame),
        );
        if (sent && sent.ok) return { ok: true, result: sent.result };
        return { ok: false, error: (sent && sent.error) || { code: 'op_failed', message: 'no reply' } };
      },
    },
  };
}

test.after(() => {
  hubBridge._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// The set, the deadline, the direct path
// ---------------------------------------------------------------------------------------------

test('PROGRAM_OPS is the closed set and the deadline is the program tools\' 30 s', () => {
  assert.deepEqual([...PROGRAM_OPS], [
    'program.join',
    'program.deliver',
    'program.release',
    'program.notice',
    'program.call',
    'program.claims_digest',
    // The cross-machine session ask rides this SAME transport —
    // one named op each way, so `registerProgramOps` gives both their `relay.` forms for free.
    'ask.deliver',
    'ask.settle',
    // The group replication trio rides the same transport,
    // for the same reason — push, the anti-entropy digest, and the cross-machine close.
    'group.push',
    'group.digest',
    'group.close_members',
    // The HOME fetch for
    // a cited id this machine does not hold rides the same transport, so lib/hub-bridge.js#RELAYABLE_OPS
    // derives its relay form for free and the set stays closed.
    'object.attest',
    // Lanes on another pool machine.
    'program.lane_probe',
    'program.lane_launch',
    'program.lane_control',
  ]);
  assert.equal(Object.isFrozen(PROGRAM_OPS), true, 'the set is closed — nothing widens it at runtime');
  assert.equal(PEER_DEADLINE_MS, 30000, 'the Memda program tools\' default timeout_ms');
});

test('direct path: the frame names the target machine, the caller session and the op\'s args', async () => {
  const { calls, box } = fakeBox({ ok: true, result: { joined: true, member_revision: 1 } });
  const args = { delivery_id: 'box-a:join:7', program_id: 'p-1' };
  const answer = await sendToMachine({
    machineInstanceId: 'box-b',
    callerSessionId: 'em-session-1',
    op: 'program.join',
    args,
  }, { hubBridgeBox: box });

  assert.deepEqual(calls, [{
    machine: 'box-b',
    callerSessionId: 'em-session-1',
    op: 'program.join',
    args,
    deadlineMs: PEER_DEADLINE_MS,
  }], 'the box lane is asked for exactly the target, the caller, the op and its args');
  assert.deepEqual(answer, { ok: true, result: { joined: true, member_revision: 1 } });
});

test('a missing args defaults to {}, an absent result to null, and truncation rides through', async () => {
  const omitted = fakeBox({ ok: true, result: undefined });
  assert.deepEqual(
    await sendToMachine({ machineInstanceId: 'box-b', callerSessionId: 's', op: 'program.notice' }, { hubBridgeBox: omitted.box }),
    { ok: true, result: null },
  );
  assert.deepEqual(omitted.calls[0].args, {}, 'no args -> the lane carries an empty object');

  const truncated = fakeBox({ ok: true, result: { preview: 'x' }, truncated: true });
  assert.deepEqual(
    await sendToMachine({ machineInstanceId: 'box-b', callerSessionId: 's', op: 'program.notice' }, { hubBridgeBox: truncated.box }),
    { ok: true, result: { preview: 'x' }, truncated: true },
  );
});

// ---------------------------------------------------------------------------------------------
// Every refusal, local and mapped
// ---------------------------------------------------------------------------------------------

test('an op outside the closed set is refused locally and NEVER put on the wire', async () => {
  const { calls, box } = fakeBox({ ok: true, result: {} });
  const answer = await sendToMachine({
    machineInstanceId: 'box-b',
    callerSessionId: 's',
    op: 'fs.read',
    args: { path: '/etc/hosts' },
  }, { hubBridgeBox: box });
  assert.equal(answer.ok, false);
  assert.equal(answer.code, 'op_not_allowed');
  assert.equal(answer.retryable, false);
  assert.equal(calls.length, 0, 'a non-program op is refused before any frame exists');
});

test('a program op without a target machine is refused locally (never the creator hub)', async () => {
  const { calls, box } = fakeBox({ ok: true, result: {} });
  for (const machine of [undefined, '', '   ']) {
    const answer = await sendToMachine({
      machineInstanceId: machine,
      callerSessionId: 's',
      op: 'program.join',
      args: {},
    }, { hubBridgeBox: box });
    assert.equal(answer.code, 'machine_required', `machine ${JSON.stringify(machine)} must be refused`);
    assert.equal(answer.retryable, false);
  }
  assert.equal(calls.length, 0, 'an unnamed machine never reaches the lane (a `machine`-less call would run on the hub itself)');
});

test('every peer error code maps to its program code and retryable flag', () => {
  const table = [
    ['hub_unreachable', 'machine_unreachable', true],
    ['machine_unreachable', 'machine_unreachable', true],
    ['hub_busy', 'machine_unreachable', true],
    ['deadline', 'machine_unreachable', true],
    ['op_unknown', 'peer_without_program_pool', false],
    ['caller_session_not_on_machine', 'caller_not_verified', false],
    ['args_too_large', 'args_too_large', false],
    // Anything the table does not name keeps ITS OWN code and is never retryable.
    ['relay_unsupported', 'relay_unsupported', false],
    ['relay_target_is_caller', 'relay_target_is_caller', false],
    ['hub_grant_required', 'hub_grant_required', false],
    ['hub_bridge_denied', 'hub_bridge_denied', false],
  ];
  for (const [source, code, retryable] of table) {
    assert.deepEqual(
      mapPeerError({ code: source, message: `m-${source}` }),
      { ok: false, code, message: `m-${source}`, retryable },
      `${source} -> ${code}`,
    );
  }
  // A refusal with no usable code is `op_failed`, never a crash and never a renamed protocol code.
  assert.deepEqual(mapPeerError({}), { ok: false, code: 'op_failed', message: 'op_failed', retryable: false });
  assert.deepEqual(mapPeerError(new Error('boom')), { ok: false, code: 'op_failed', message: 'boom', retryable: false });
});

// ---------------------------------------------------------------------------------------------
// "may have run" is distinct from "never sent"
// ---------------------------------------------------------------------------------------------

test('outcome_unknown and peer_deadline map to a NON-retryable outcome_unknown', async () => {
  // The signed peer lane answers outcome_unknown when a byte reached the peer's handler
  // (lib/hub-bridge-peer.js `_outcomeUnknown`) and peer_deadline when the call's total deadline
  // expired — which can be after the write. Both must stay distinct from a pre-wire unreachable.
  for (const code of ['outcome_unknown', 'peer_deadline']) {
    assert.deepEqual(
      mapPeerError({ code, message: `${code} text` }),
      { ok: false, code: 'outcome_unknown', message: `${code} text`, retryable: false },
      `${code} -> outcome_unknown, never retried`,
    );
  }
  // ...end to end: a transport answer carrying it reaches the caller with the same shape.
  for (const code of ['outcome_unknown', 'peer_deadline']) {
    const { box } = fakeBox({ ok: false, error: { code, message: `the command may have run (${code})` } });
    assert.deepEqual(
      await sendToMachine({ machineInstanceId: 'box-b', callerSessionId: 's', op: 'program.deliver' }, { hubBridgeBox: box }),
      { ok: false, code: 'outcome_unknown', message: `the command may have run (${code})`, retryable: false },
    );
  }
  // The pre-wire failures are UNCHANGED: still retryable machine_unreachable.
  for (const code of ['machine_unreachable', 'hub_unreachable', 'hub_busy', 'deadline']) {
    const { box } = fakeBox({ ok: false, error: { code, message: `${code} text` } });
    assert.deepEqual(
      await sendToMachine({ machineInstanceId: 'box-b', callerSessionId: 's', op: 'program.deliver' }, { hubBridgeBox: box }),
      { ok: false, code: 'machine_unreachable', message: `${code} text`, retryable: true },
    );
  }
});

test('sendToMachine clamps req.deadlineMs to [1000, PEER_DEADLINE_MS] and forwards it', async () => {
  for (const [asked, expected] of [
    [undefined, PEER_DEADLINE_MS],
    [5000, 5000],
    [2500.9, 2500],
    [500, 1000],
    [1, 1000],
    [0, PEER_DEADLINE_MS],
    [-5, PEER_DEADLINE_MS],
    ['2500', 2500],
    [PEER_DEADLINE_MS + 1, PEER_DEADLINE_MS],
    [999999, PEER_DEADLINE_MS],
    ['nope', PEER_DEADLINE_MS],
  ]) {
    const { calls, box } = fakeBox({ ok: true, result: {} });
    await sendToMachine({
      machineInstanceId: 'box-b', callerSessionId: 's', op: 'program.join', args: {}, deadlineMs: asked,
    }, { hubBridgeBox: box });
    assert.equal(calls[0].deadlineMs, expected, `deadlineMs ${JSON.stringify(asked)} must clamp to ${expected}`);
  }
});

test('the four transport codes arrive as machine_unreachable (retryable), everything else in place', async () => {
  for (const [code, expected, retryable] of [
    ['hub_unreachable', 'machine_unreachable', true],
    ['machine_unreachable', 'machine_unreachable', true],
    ['hub_busy', 'machine_unreachable', true],
  ]) {
    const { box } = fakeBox({ ok: false, error: { code, message: `${code} text` } });
    const answer = await sendToMachine({ machineInstanceId: 'box-b', callerSessionId: 's', op: 'program.join' }, { hubBridgeBox: box });
    assert.deepEqual(answer, { ok: false, code: expected, message: `${code} text`, retryable });
  }

  const argsTooLarge = fakeBox({ ok: false, error: { code: 'args_too_large', message: 'args exceeds 262144 bytes' } });
  assert.deepEqual(
    await sendToMachine({ machineInstanceId: 'box-b', callerSessionId: 's', op: 'program.deliver' }, { hubBridgeBox: argsTooLarge.box }),
    { ok: false, code: 'args_too_large', message: 'args exceeds 262144 bytes', retryable: false },
  );

  // An envelope with no `error` at all is still a named refusal.
  const empty = fakeBox({ ok: false });
  assert.deepEqual(
    await sendToMachine({ machineInstanceId: 'box-b', callerSessionId: 's', op: 'program.deliver' }, { hubBridgeBox: empty.box }),
    { ok: false, code: 'op_failed', message: 'op_failed', retryable: false },
  );
});

test('a call() that REJECTS is answered as a named refusal — sendToMachine never rejects', async () => {
  const rejecting = { call: async () => { throw Object.assign(new Error('lane exploded'), { code: 'hub_bridge_disabled' }); } };
  assert.deepEqual(
    await sendToMachine({ machineInstanceId: 'box-b', callerSessionId: 's', op: 'program.join' }, { hubBridgeBox: rejecting }),
    { ok: false, code: 'hub_bridge_disabled', message: 'lane exploded', retryable: false },
  );

  const throwing = { call: async () => { throw new Error('no code here'); } };
  assert.deepEqual(
    await sendToMachine({ machineInstanceId: 'box-b', callerSessionId: 's', op: 'program.join' }, { hubBridgeBox: throwing }),
    { ok: false, code: 'op_failed', message: 'no code here', retryable: false },
  );
});

test('an unwired box lane is a named wiring refusal, not "machine unreachable"', async () => {
  assert.deepEqual(
    await sendToMachine({ machineInstanceId: 'box-b', callerSessionId: 's', op: 'program.join' }, {}),
    { ok: false, code: 'bridge_not_wired', message: 'hubBridgeBox.call is not wired on this machine', retryable: false },
  );
});

// ---------------------------------------------------------------------------------------------
// The flag
// ---------------------------------------------------------------------------------------------

test('CTM_PROGRAM_POOL=0 refuses before anything is sent', async () => {
  const saved = process.env.CTM_PROGRAM_POOL;
  process.env.CTM_PROGRAM_POOL = '0';
  try {
    assert.equal(programPoolEnabled(), false, 'the one reader sees the flag');
    const { calls, box } = fakeBox({ ok: true, result: {} });
    const answer = await sendToMachine({
      machineInstanceId: 'box-b',
      callerSessionId: 's',
      op: 'program.join',
      args: {},
    }, { hubBridgeBox: box });
    assert.deepEqual(answer, {
      ok: false,
      code: 'program_pool_disabled',
      message: 'CTM_PROGRAM_POOL=0 on this machine',
      retryable: false,
    });
    assert.equal(calls.length, 0, 'a disabled pool never touches a link');
  } finally {
    if (saved === undefined) delete process.env.CTM_PROGRAM_POOL;
    else process.env.CTM_PROGRAM_POOL = saved;
  }
  assert.equal(programPoolEnabled(), true, 'the flag read is per call, never memoized');
});

test('the peer side of the same flag is the lane\'s op_unknown -> peer_without_program_pool', async () => {
  // A peer that never registered the op (a build from before the op registry, or its own CTM_PROGRAM_POOL=0) answers
  // `op_unknown` — the exact code lib/hub-bridge.js `handleRequest` returns for an unregistered name.
  const { frames, box } = laneAdapter(() => ({ machineInstanceId: 'box-b' }));
  const unknown = await box.call({ machine: 'box-b', callerSessionId: 's', op: 'bogus.not_registered', args: {} });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'op_unknown');
  assert.equal(frames[0].ok, false);

  const { box: mappedBox } = fakeBox({ ok: false, error: { code: 'op_unknown', message: 'unknown bridge op: program.join' } });
  assert.deepEqual(
    await sendToMachine({ machineInstanceId: 'box-c', callerSessionId: 's', op: 'program.join' }, { hubBridgeBox: mappedBox }),
    { ok: false, code: 'peer_without_program_pool', message: 'unknown bridge op: program.join', retryable: false },
  );
});

// ---------------------------------------------------------------------------------------------
// The RELAYABLE_OPS append is what makes a program op relayable
// ---------------------------------------------------------------------------------------------

test('RELAYABLE_OPS carries the program ops after the four host ops (frozen, no duplicates)', () => {
  const relayable = hubBridge.RELAYABLE_OPS;
  assert.deepEqual([...relayable], ['exec', 'fs.read', 'fs.list', 'fs.put', ...PROGRAM_OPS, 'machine.state', 'population.member_read', 'population.interest', 'population.directory_announce', 'population.directory_read', 'session.read', 'machine.diagnostics', 'landing.forward', 'relay.setup', 'relay.setup_state', 'session_index.transfer', 'presence.read']); // + the source-level appends: session ask, pool memory, relay setup, session index, presence
  assert.equal(Object.isFrozen(relayable), true, 'the set is still frozen — the append is source-level');
  assert.equal(new Set(relayable).size, relayable.length, 'no duplicate names');
});

// ---------------------------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------------------------

test('registerProgramOps registers the six ops (tier none) plus their six relay forms', () => {
  hubBridge._resetForTests();
  hubBridge.configure({ now: () => 1, getMirrorSessionMachine: () => null });
  const before = hubBridge.listOps();

  registerProgramOps(hubBridge, { handlers: {} });

  const added = hubBridge.listOps().filter((name) => !before.includes(name));
  assert.deepEqual(added, [...PROGRAM_OPS, ...PROGRAM_OPS.map((op) => `relay.${op}`)].sort());
  for (const op of PROGRAM_OPS) {
    assert.ok(hubBridge.listOps().includes(op), `${op} is registered`);
    assert.ok(hubBridge.listOps().includes(`relay.${op}`), `relay.${op} is registered`);
  }
  assert.throws(() => registerProgramOps(null, {}), /registerProgramOps: hubBridge\.registerOp must be a function/);
});

test('with no handler an op answers op_not_ready; a registered handler answers, with the hub callCtx', async () => {
  hubBridge._resetForTests();
  hubBridge.configure({
    selfIdentity: () => ({ instanceId: 'hub-a', displayName: 'Hub A' }),
    // The caller session IS mirrored from the calling machine — the refusal picture.
    getMirrorSessionMachine: (id) => (id === 'caller-session-1' ? { machineInstanceId: 'box-b' } : null),
    now: () => 7,
  });
  const seen = [];
  registerProgramOps(hubBridge, {
    handlers: {
      'program.claims_digest': async (args, callCtx) => {
        seen.push({ args, callCtx });
        return { digest: 'd-1' };
      },
    },
  });

  const frames = [];
  const dispatched = async (op, args) => {
    frames.length = 0;
    const sent = await hubBridge.handleRequest(
      { machineInstanceId: 'box-b', machineName: 'Box B' },
      requestFrame({ op, args }),
      (frame) => frames.push(frame),
    );
    return sent;
  };

  // An op with no handler is NAMED (`op_not_ready`) — the op exists, its handler does not.
  const notReady = await dispatched('program.join', { delivery_id: 'd-1' });
  assert.equal(notReady.ok, true, 'the lane ran the op');
  assert.deepEqual(notReady.result, { ok: false, error: { code: 'op_not_ready' } });

  // A registered handler runs, and its callCtx is the hub's ({link, machineInstanceId,
  // callerSessionId, op, tier, now, hubInstanceId}) — the caller is already verified at that point.
  const answered = await dispatched('program.claims_digest', { program_id: 'p-1' });
  assert.equal(answered.ok, true);
  assert.deepEqual(answered.result, { digest: 'd-1' });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].args, { program_id: 'p-1' });
  assert.equal(seen[0].callCtx.machineInstanceId, 'box-b', 'the op sees the CALLING machine (from the link)');
  assert.equal(seen[0].callCtx.callerSessionId, 'caller-session-1');
  assert.equal(seen[0].callCtx.op, 'program.claims_digest');
  assert.equal(seen[0].callCtx.tier, 'none', 'program ops are tier none — membership, not a host grant, is the authority');
  assert.equal(seen[0].callCtx.hubInstanceId, 'hub-a');
});

// ---------------------------------------------------------------------------------------------
// The caller is verified by the hub, and the refusal maps
// ---------------------------------------------------------------------------------------------

test('a callerSessionId not mirrored from the calling machine arrives as caller_not_verified', async () => {
  const { frames, box } = laneAdapter(
    (id) => (id === 'mirrored-session-1' ? { machineInstanceId: 'box-b' } : null),
  );
  // The op must EXIST on the hub, or `op_unknown` (checked first) would answer instead of.
  const registered = [];
  const originalRegister = hubBridge.registerOp;
  hubBridge.registerOp = (name, def) => { registered.push(name); return originalRegister.call(hubBridge, name, def); };
  registerProgramOps(hubBridge, { handlers: {} });
  hubBridge.registerOp = originalRegister;
  assert.ok(registered.includes('program.join'), 'the program op is registered on the hub for this test');

  const refused = await sendToMachine({
    machineInstanceId: 'box-b',
    callerSessionId: 'a-session-this-hub-never-saw',
    op: 'program.join',
    args: {},
  }, { hubBridgeBox: box });

  assert.deepEqual(refused, {
    ok: false,
    code: 'caller_not_verified',
    message: 'session a-session-this-hub-never-saw is not mirrored from machine box-b',
    retryable: false,
  });
  assert.equal(frames[0].error.code, 'caller_session_not_on_machine', 'the hub\'s own code is what answers');
  assert.equal(frames[0].ok, false, 'nothing ran: the refusal is the whole reply');

  // The SAME call with the mirrored session passes the check and reaches the op (which has no handler yet).
  const allowed = await sendToMachine({
    machineInstanceId: 'box-b',
    callerSessionId: 'mirrored-session-1',
    op: 'program.join',
    args: {},
  }, { hubBridgeBox: box });
  assert.deepEqual(allowed, {
    ok: true,
    result: { ok: false, error: { code: 'op_not_ready' } },
  }, 'the transport ships: the op runs and answers op_not_ready until its handler is installed');
});

// ---------------------------------------------------------------------------------------------
// The DRAIN'S OWN WIRING: WHICH module lib/program/events-wiring.js#startProgramEvents
// hands the transport as `hubBridgeBox`.
//
// It read `S.hubBridge` (lib/hub-bridge.js, the LOCAL dispatcher — no `call`) until this change, so
// sendToMachine refused every op the drain sent with `bridge_not_wired` before any
// lane was chosen; `bridge_not_wired` is in the ask core's NO_ROUTE_CODES, so an `ask.settle` verdict
// went terminal on its FIRST attempt and the asker's machine was never told.
// ---------------------------------------------------------------------------------------------

test('the drain hands sendToMachine the box DIALER (hub-bridge-box), whose call() the transport requires', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'program', 'events-wiring.js'), 'utf8');
  const wiring = source.match(/sendToMachine:\s*\(req\)\s*=>\s*require\('\.\/peer-transport'\)\.sendToMachine\([^\n]*/);
  assert.ok(wiring, 'startProgramEvents wires the drain\'s program transport');
  assert.match(wiring[0], /hubBridgeBox:\s*S\.hubBridgeBox\b/, `the dep must be the dialer: ${wiring[0]}`);

  // ...and WHY that name is load-bearing, proved through the transport rather than by string match:
  // the dialer exports `call`, the local dispatcher it was mis-wired to does not — and the dep with
  // no `call` is exactly the refusal the bug produced on every drain-sent op.
  const dialer = require('../lib/hub-bridge-box');
  const localDispatcher = require('../lib/hub-bridge');
  assert.equal(typeof dialer.call, 'function', 'lib/hub-bridge-box.js is the module with `call`');
  assert.equal(typeof localDispatcher.call, 'undefined', 'lib/hub-bridge.js is the LOCAL dispatcher and exports none');
  assert.deepEqual(
    await sendToMachine({ machineInstanceId: 'box-b', callerSessionId: 's', op: 'ask.settle', args: {} }, { hubBridgeBox: localDispatcher }),
    { ok: false, code: 'bridge_not_wired', message: 'hubBridgeBox.call is not wired on this machine', retryable: false },
    'the mis-wired dep refuses BEFORE any lane exists — read as "no route", never as a slow machine',
  );
});
