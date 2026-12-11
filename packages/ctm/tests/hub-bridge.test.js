'use strict';

// The HUB side of the box -> hub request lane, plus the WS auth rule that admits the two frames the
// box receives.
//
//   The `hub-bridge-hello` WS rule carries peerControl; a device-scope auth that lacks
//          peer-control is refused by authorize().
//   A 5th concurrent request for one machine -> hub_busy; a result over 1 MiB -> truncated;
//          args over 256 KiB -> args_too_large.
//   CTM_HUB_BRIDGE=0 -> hub_bridge_disabled (set in before(), restored in after()).
//   caller_session_not_on_machine when the resolver (injected) does not bind the caller to
//          the link's machine; op_unknown and op_failed are named, never a throw.
//
// No server, no port, no db: the dispatcher is driven directly with an injected deps object and a
// recorded `send`.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const hubBridge = require('../lib/hub-bridge');
const { registerHostOps } = require('../lib/hub-bridge-ops');
const { PUT_CHUNK_BYTES } = require('../lib/hub-bridge-put-op');
const { getWsAuthRule, authorize } = require('../lib/auth-rules');

const MACHINE = 'box-instance-1';
const SESSION = 'box-session-1';

// A deps bag whose ownership resolver binds EXACTLY SESSION to MACHINE — the ownership picture with no
// catalog, no registry, no db.
function makeDeps(overrides = {}) {
  let nowMs = 1000;
  return {
    deps: {
      selfIdentity: () => ({ instanceId: 'hub-instance-1', displayName: 'Hub Laptop' }),
      getMirrorSessionMachine: (id) => (id === SESSION ? { machineInstanceId: MACHINE, machineName: 'Box A' } : null),
      now: () => { nowMs += 1; return nowMs; },
      ...overrides,
    },
  };
}

function linkFor(machineInstanceId = MACHINE) {
  return { machineInstanceId, kind: 'control' };
}

function recorder() {
  const frames = [];
  return { frames, send: (f) => frames.push(f) };
}

function requestFor(overrides = {}) {
  return {
    type: 'hub-bridge-request',
    v: 1,
    rid: 'rid-1',
    callerSessionId: SESSION,
    op: 'ping',
    args: {},
    deadlineMs: 30000,
    ...overrides,
  };
}

test.before(() => {
  process.env.CTM_HUB_BRIDGE = '1';
});

test.after(() => {
  delete process.env.CTM_HUB_BRIDGE;
  hubBridge._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// The WS auth rule for the frame the BOX receives from the hub
// ---------------------------------------------------------------------------------------------

test('hub-bridge-hello/hub-bridge-response are peerControl, and a non-peer device auth is refused', () => {
  for (const type of ['hub-bridge-hello', 'hub-bridge-response']) {
    const rule = getWsAuthRule(type);
    assert.ok(rule, `${type} must have a WS auth rule row`);
    assert.equal(rule.peerControl, true, `${type} must carry the peerControl flag`);
    // The tuple is flag-only (byte-for-byte the pre-change read row), so a device-scope principal
    // that lacks the row's own scope stays refused — `peerControl` ADDS a bearer, it never widens a
    // non-peer caller (the same proof tests/peer-control-auth.test.js makes for every row).
    const deviceAuth = { authenticated: true, isLoopback: false, scopes: new Set(['respond']), stepUpFresh: false };
    const decision = authorize(deviceAuth, rule);
    assert.equal(decision.ok, false, `${type} must refuse a device-scope (non-peer) auth`);
    assert.equal(decision.status, 403);
    assert.equal(decision.code, 'insufficient_scope');
    // An UNauthenticated socket is refused too (the normal auth refusal, not a crash).
    assert.equal(authorize({ authenticated: false, scopes: new Set() }, rule).status, 401);
    // The peer-control bearer is admitted (that is the hub's CONTROL link and nothing else).
    const peerAuth = { authenticated: true, isLoopback: false, scopes: new Set(['peer-control']) };
    assert.equal(authorize(peerAuth, rule).ok, true, `${type} must admit the peer-control bearer`);
  }
});

// ---------------------------------------------------------------------------------------------
// The happy path + ownership
// ---------------------------------------------------------------------------------------------

test('the hello names this hub, and a ping from a mirrored session answers with the hub identity', async () => {
  hubBridge._resetForTests();
  const h = makeDeps();
  hubBridge.configure(h.deps);

  // The hello now also names
  // THIS process's incarnation (minted once) and the host boot instant. They are process-global, so
  // the rest of the frame is compared exactly and the two new fields are pinned by shape.
  const { INCARNATION } = require('../lib/process-incarnation');
  const helloFrame = hubBridge.controlHelloFrame();
  const { incarnation, hostBootAt, ...helloRest } = helloFrame;
  assert.deepEqual(helloRest, {
    type: 'hub-bridge-hello', v: 1, hubInstanceId: 'hub-instance-1', hubDisplayName: 'Hub Laptop',
    members: [], // Additive roster; this fixture registers no machines
  });
  assert.equal(incarnation, INCARNATION, 'the ONE incarnation this process minted');
  assert.match(incarnation, /^[0-9a-f]{8}$/, '4 random bytes, hex');
  assert.equal(typeof hostBootAt, 'number');
  assert.equal(hostBootAt, Math.floor(hostBootAt / 1000) * 1000, 'whole seconds');

  const { frames, send } = recorder();
  const sent = await hubBridge.handleRequest(linkFor(), requestFor(), send);
  assert.equal(sent.type, 'hub-bridge-response');
  assert.equal(sent.rid, 'rid-1');
  assert.equal(sent.ok, true);
  assert.equal(sent.result.hubInstanceId, 'hub-instance-1');
  assert.equal(typeof sent.result.at, 'number');
  assert.equal(frames.length, 1, 'exactly one response per rid');
});

test('a caller session the hub does not mirror from THIS machine is refused with caller_session_not_on_machine', async () => {
  hubBridge._resetForTests();
  hubBridge.configure(makeDeps().deps);
  const { frames, send } = recorder();

  // (a) a session this hub does not know at all
  await hubBridge.handleRequest(linkFor(), requestFor({ callerSessionId: 'someone-elses-session' }), send);
  assert.equal(frames[0].ok, false);
  assert.equal(frames[0].error.code, 'caller_session_not_on_machine');

  // (b) the session IS mirrored — but from ANOTHER machine than the link's
  frames.length = 0;
  await hubBridge.handleRequest(linkFor('box-instance-OTHER'), requestFor(), send);
  assert.equal(frames[0].error.code, 'caller_session_not_on_machine');

  // (c) an empty callerSessionId can never be proven to belong to the machine
  frames.length = 0;
  await hubBridge.handleRequest(linkFor(), requestFor({ callerSessionId: '' }), send);
  assert.equal(frames[0].error.code, 'caller_session_not_on_machine');
});

test('freshness: a miss refreshes that ONE machine\'s catalog once, then succeeds', async () => {
  hubBridge._resetForTests();
  let known = false;
  const refreshes = [];
  hubBridge.configure(makeDeps({
    // The first check misses (the hub's copy is stale); the refresh is what makes the session known.
    getMirrorSessionMachine: (id) => (id === SESSION && known ? { machineInstanceId: MACHINE } : null),
    refreshMachineCatalog: async (machineInstanceId) => { refreshes.push(machineInstanceId); known = true; return { ok: true }; },
  }).deps);

  const { frames, send } = recorder();
  const sent = await hubBridge.handleRequest(linkFor(), requestFor(), send);
  assert.equal(sent.ok, true, `the refreshed catalog made the caller known: ${JSON.stringify(sent)}`);
  assert.deepEqual(refreshes, [MACHINE], 'exactly one refresh, for the link\'s machine');
  assert.equal(frames.length, 1);
});

test('freshness: a SECOND miss still refuses with caller_session_not_on_machine (no loop)', async () => {
  hubBridge._resetForTests();
  const refreshes = [];
  hubBridge.configure(makeDeps({
    getMirrorSessionMachine: () => null,
    refreshMachineCatalog: async (machineInstanceId) => { refreshes.push(machineInstanceId); return { ok: true }; },
  }).deps);

  const { frames, send } = recorder();
  await hubBridge.handleRequest(linkFor(), requestFor(), send);
  assert.equal(frames[0].ok, false);
  assert.equal(frames[0].error.code, 'caller_session_not_on_machine');
  assert.deepEqual(refreshes, [MACHINE], 'the refresh ran once and was not repeated');
});

test('freshness: the refresh is bounded by the request deadline and a fault is not fatal', async () => {
  hubBridge._resetForTests();
  let cleared = 0;
  let budgetMs = 0;
  const timers = new Map();
  let seq = 0;
  hubBridge.configure(makeDeps({
    getMirrorSessionMachine: () => null,
    // A refresh that NEVER settles: the deadline is the only thing that ends it.
    refreshMachineCatalog: () => new Promise(() => {}),
    setTimeoutFn: (fn, ms) => { budgetMs = ms; const id = ++seq; timers.set(id, fn); return id; },
    clearTimeoutFn: (id) => { cleared += 1; timers.delete(id); },
  }).deps);

  const { frames, send } = recorder();
  // Fire the deadline timer from the outside, then let the request finish.
  const pending = hubBridge.handleRequest(linkFor(), requestFor({ deadlineMs: 7000 }), send);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(budgetMs, 7000, 'the refresh races the request\'s own deadline');
  for (const fn of [...timers.values()]) fn();
  await pending;
  assert.equal(frames[0].error.code, 'caller_session_not_on_machine');
  assert.equal(cleared, 1, 'the timer is cleared once the race is over');

  // A THROWING refresh is "cannot prove ownership" — the refusal, never a rejected handler.
  hubBridge._resetForTests();
  hubBridge.configure(makeDeps({
    getMirrorSessionMachine: () => null,
    refreshMachineCatalog: () => { throw new Error('catalog exploded'); },
  }).deps);
  const second = recorder();
  const sent = await hubBridge.handleRequest(linkFor(), requestFor(), second.send);
  assert.equal(sent.ok, false);
  assert.equal(sent.error.code, 'caller_session_not_on_machine');
});

test('validation: unknown op -> op_unknown, a thrown op -> op_failed (never a crash), a bad version -> bad_request', async () => {
  hubBridge._resetForTests();
  hubBridge.configure(makeDeps().deps);
  const { frames, send } = recorder();

  await hubBridge.handleRequest(linkFor(), requestFor({ op: 'exec' }), send);
  assert.equal(frames[0].error.code, 'op_unknown');

  frames.length = 0;
  hubBridge.registerOp('boom', { tier: 'none', run: async () => { throw new Error('kaboom'); } });
  await hubBridge.handleRequest(linkFor(), requestFor({ op: 'boom' }), send);
  assert.equal(frames[0].ok, false);
  assert.equal(frames[0].error.code, 'op_failed');
  assert.equal(frames[0].error.message, 'kaboom');

  frames.length = 0;
  await hubBridge.handleRequest(linkFor(), requestFor({ v: 2 }), send);
  assert.equal(frames[0].error.code, 'bad_request');
});

// ---------------------------------------------------------------------------------------------
// The bounds
// ---------------------------------------------------------------------------------------------

test('a 5th concurrent request for one machine is hub_busy', async () => {
  hubBridge._resetForTests();
  // A run that never settles until we release it, so all four stay in flight.
  const gates = [];
  hubBridge.configure(makeDeps().deps);
  hubBridge.registerOp('hold', { tier: 'none', run: () => new Promise((resolve) => { gates.push(resolve); }) });

  const sends = [];
  const inFlight = [];
  for (let i = 0; i < 4; i += 1) {
    inFlight.push(hubBridge.handleRequest(linkFor(), requestFor({ op: 'hold', rid: `rid-${i}` }), (f) => sends.push(f)));
  }
  // The 5th is refused with hub_busy (nothing ran).
  const fifth = await hubBridge.handleRequest(linkFor(), requestFor({ op: 'hold', rid: 'rid-4' }), (f) => sends.push(f));
  assert.equal(fifth.ok, false);
  assert.equal(fifth.error.code, 'hub_busy');
  assert.equal(gates.length, 4, 'only four runs started');

  // Release the four; each writes exactly one ok response, and the slot frees.
  for (const resolve of gates) resolve({ ok: true });
  await Promise.all(inFlight);
  assert.equal(sends.length, 5);
  assert.equal(sends.filter((f) => f.ok === true).length, 4);

  // The bound is per machine: a different machine's link has its own four.
  hubBridge.configure(makeDeps({ getMirrorSessionMachine: () => ({ machineInstanceId: 'box-2' }) }).deps);
  const ok = await hubBridge.handleRequest({ machineInstanceId: 'box-2', kind: 'control' }, requestFor({ op: 'ping' }), () => {});
  assert.equal(ok.ok, true);
});

test('args over 256 KiB -> args_too_large; a result over 1 MiB -> truncated:true', async () => {
  hubBridge._resetForTests();
  hubBridge.configure(makeDeps().deps);
  const { frames, send } = recorder();

  await hubBridge.handleRequest(linkFor(), requestFor({ args: { blob: 'x'.repeat(256 * 1024 + 1) } }), send);
  assert.equal(frames[0].ok, false);
  assert.equal(frames[0].error.code, 'args_too_large');

  frames.length = 0;
  hubBridge.registerOp('big', { tier: 'none', run: async () => ({ blob: 'y'.repeat(1024 * 1024 + 64) }) });
  await hubBridge.handleRequest(linkFor(), requestFor({ op: 'big' }), send);
  assert.equal(frames[0].ok, true);
  assert.equal(frames[0].truncated, true);
  assert.equal(frames[0].result.truncated, true);
  assert.equal(typeof frames[0].result.preview, 'string');
  assert.ok(frames[0].result.preview.length > 0, 'the preview carries the first 1 MiB of JSON text');
});

// ---------------------------------------------------------------------------------------------
// The flag
// ---------------------------------------------------------------------------------------------

test('CTM_HUB_BRIDGE=0 -> hub_bridge_disabled', async () => {
  hubBridge._resetForTests();
  hubBridge.configure(makeDeps().deps);
  process.env.CTM_HUB_BRIDGE = '0';
  try {
    assert.equal(hubBridge.isEnabled(), false);
    const { frames, send } = recorder();
    const sent = await hubBridge.handleRequest(linkFor(), requestFor(), send);
    assert.equal(sent.ok, false);
    assert.equal(sent.error.code, 'hub_bridge_disabled');
    assert.equal(frames.length, 1, 'the refusal is still exactly one response per rid');
  } finally {
    process.env.CTM_HUB_BRIDGE = '1';
  }
});

// ---------------------------------------------------------------------------------------------
// The owner-run primitive
// ---------------------------------------------------------------------------------------------

test('RELAYABLE_OPS is the closed owner-run set (+ the six program-pool ops)', () => {
  assert.deepEqual(hubBridge.RELAYABLE_OPS, ['exec', 'fs.read', 'fs.list', 'fs.put',
    'program.join', 'program.deliver', 'program.release', 'program.notice', 'program.call', 'program.claims_digest',
    'ask.deliver', 'ask.settle',
    'group.push', 'group.digest', 'group.close_members', // the group replica trio
    'object.attest', // the home fetch for a cited id this machine does not hold
    'program.lane_probe', 'program.lane_launch', 'program.lane_control', // lanes on another pool machine
    'machine.state', // the read-tier machine state op
    'population.member_read', 'population.interest', 'population.directory_announce', 'population.directory_read', // a member reaches a root only via the hub
    'session.read', // a named sibling reads one session for us
    'machine.diagnostics', // the typed read-only health snapshot
    'landing.forward', // the purpose-scoped mirror -> integrator forward
    'relay.setup', 'relay.setup_state', // the hub dispatches, the MEMBER runs its own setup
    'session_index.transfer', // The session-index transfer
    'presence.read']); // The owner-presence read, the same body as GET /api/owner-presence
  assert.equal(Object.isFrozen(hubBridge.RELAYABLE_OPS), true, 'the set is frozen — nothing widens it at runtime');
});

// ---------------------------------------------------------------------------------------------
// The session-group replica trio
// ---------------------------------------------------------------------------------------------

test('a group op is MACHINE-SCOPED — an attested pool peer with no caller session is accepted, an identity-less link is refused', async () => {
  hubBridge._resetForTests();
  hubBridge.configure(makeDeps().deps);
  const { registerProgramOps } = require('../lib/program/peer-transport');
  const GROUP_OPS = ['group.push', 'group.digest', 'group.close_members'];
  const ran = [];
  registerProgramOps(hubBridge, {
    // Hermetic: an EMPTY member registry, so the `relay.` form resolves no target (`machine_unknown`)
    // without ever consulting this machine's real catalog.
    machineRows: () => [],
    handlers: {
      'group.push': async (args, callCtx) => { ran.push({ op: callCtx.op, session: callCtx.callerSessionId }); return { ok: true, applied: 1 }; },
      'group.digest': async () => ({ ok: true, same: true }),
      'group.close_members': async () => ({ ok: true, closed: [], leftLanes: [] }),
    },
  });

  // (a) the sets: the trio is relayable AND machine-scoped, and no other op joined it.
  assert.deepEqual(hubBridge.MACHINE_SCOPED_RELAY_OPS, [
    'population.member_read', 'population.interest', 'population.directory_announce', 'population.directory_read',
    ...GROUP_OPS, // replication carries no caller session of its own
    'session_index.transfer', // The session-index transfer, also session-less
  ]);
  for (const op of GROUP_OPS) {
    assert.ok(hubBridge.RELAYABLE_OPS.includes(op), `${op} is carried by the relay lane`);
    assert.ok(hubBridge.listOps().includes(op), `${op} is registered`);
  }

  // The replicator's OWN frame: a signed peer link (identity proved by the route's signature check),
  // and an empty caller session — the proof `machineScoped` exists to skip.
  const PEER = { machineInstanceId: MACHINE, kind: 'peer', sessionAttested: true };
  const peer = recorder();
  const accepted = await hubBridge.handleRequest(PEER, requestFor({ op: 'group.digest', callerSessionId: '' }), peer.send);
  assert.equal(accepted.ok, true, `an attested peer's sessionless group op runs: ${JSON.stringify(accepted)}`);
  assert.deepEqual(accepted.result, { ok: true, same: true });
  assert.equal(peer.frames.length, 1, 'exactly one response');

  const pushed = await hubBridge.handleRequest(
    PEER, requestFor({ op: 'group.push', callerSessionId: '', args: { rows: { groups: [], members: [] } } }), peer.send,
  );
  assert.equal(pushed.ok, true, JSON.stringify(pushed));
  assert.deepEqual(ran, [{ op: 'group.push', session: '' }], 'the handler saw the frame\'s own (empty) session');

  // The third group op runs too, and the OTHER verified link kind — the hub's demand lane, which
  // proves the caller with the pool secret and a known member row and then pins `kind:'control'`
  // (lib/api/hub-bridge-demand.js:422) — is a peer in exactly this sense: `machineScoped` keys on the
  // IDENTITY the route already proved, never on how the link was spelled.
  const closed = await hubBridge.handleRequest(
    PEER, requestFor({ op: 'group.close_members', callerSessionId: '', args: { members: [] } }), peer.send,
  );
  assert.equal(closed.ok, true, JSON.stringify(closed));
  const control = recorder();
  const viaControl = await hubBridge.handleRequest(
    { kind: 'control', machineInstanceId: MACHINE, machineName: 'Box A' },
    requestFor({ op: 'group.digest', callerSessionId: '' }), control.send,
  );
  assert.equal(viaControl.ok, true, `identity, not link shape, is the requirement: ${JSON.stringify(viaControl)}`);

  // (b) a NON-peer — a link that names NO machine identity — is refused by name, and runs nothing.
  // This is the machine-scoped branch's own guard (lib/hub-bridge.js:648): the caller-session proof is
  // skipped, the machine identity is not.
  const beforePeerRuns = ran.length;
  for (const noIdentity of [{}, { kind: 'peer', sessionAttested: true }, { kind: 'control' }]) {
    const anonymous = recorder();
    const refused = await hubBridge.handleRequest(noIdentity, requestFor({ op: 'group.digest', callerSessionId: '' }), anonymous.send);
    assert.equal(refused.ok, false, `${JSON.stringify(noIdentity)} must be refused`);
    assert.equal(refused.error.code, 'bad_request', `${JSON.stringify(noIdentity)} -> ${JSON.stringify(refused.error)}`);
    assert.equal(anonymous.frames.length, 1, 'the refusal is still exactly one response per rid');
  }
  assert.equal(ran.length, beforePeerRuns, 'no identity-less frame reached a handler');

  // (d) EVERY OTHER program op is unchanged: on a peer link an empty caller session is still refused,
  // which is exactly the guard the group ops opt out of.
  const scoped = recorder();
  const sessionScoped = await hubBridge.handleRequest(PEER, requestFor({ op: 'program.join', callerSessionId: '' }), scoped.send);
  assert.equal(sessionScoped.ok, false);
  assert.equal(sessionScoped.error.code, 'bad_request');

  // (e) the RELAY form carries the flag too (lib/program/peer-transport.js `registerProgramOps`), which
  // is what lets a one-hop leg run with the same empty session: both forms reach their own op, so the
  // refusal is the relay machinery's (`machine_unknown` for a target no member matches), never the
  // caller-session pair above.
  const relayGroup = recorder();
  const relayed = await hubBridge.handleRequest(
    PEER, requestFor({ op: 'relay.group.digest', callerSessionId: '', args: { target: 'no-such-member' } }), relayGroup.send,
  );
  assert.equal(relayed.ok, false);
  assert.equal(relayed.error.code, 'machine_unknown', `the relay ran instead of being refused a caller: ${JSON.stringify(relayed)}`);

  const relayScoped = recorder();
  const relayRefused = await hubBridge.handleRequest(
    PEER, requestFor({ op: 'relay.program.join', callerSessionId: '', args: { target: 'no-such-member' } }), relayScoped.send,
  );
  assert.equal(relayRefused.ok, false);
  assert.equal(relayRefused.error.code, 'bad_request', 'a session-scoped relay op keeps the caller-session guard');
});

test('runLocalOp runs a registered op, passes the caller ctx through, and audits machine/session/via', async () => {
  hubBridge._resetForTests();
  const audits = [];
  hubBridge.configure(makeDeps({ audit: (entry) => audits.push(entry) }).deps);
  hubBridge.registerOp('wp1.echo', {
    tier: 'read',
    run: async (args, callCtx) => ({ echoed: args.value, machine: callCtx.machineInstanceId, session: callCtx.callerSessionId, op: callCtx.op, tier: callCtx.tier }),
  });

  const res = await hubBridge.runLocalOp('wp1.echo', { value: 7 }, {
    machineInstanceId: 'box-a',
    callerSessionId: 's1',
    via: 'relay:hub-1',
  });

  assert.equal(res.ok, true);
  assert.deepEqual(res.result, { echoed: 7, machine: 'box-a', session: 's1', op: 'wp1.echo', tier: 'read' });
  assert.equal(audits.length, 1, 'exactly one audit row per run');
  assert.equal(audits[0].machineId, 'box-a');
  assert.equal(audits[0].callerSessionId, 's1');
  assert.equal(audits[0].via, 'relay:hub-1', 'the relay path names itself in via, never none/trust');
  assert.equal(audits[0].argsDigest, undefined, 'the sink digests args — the primitive never hands it a digest');
  assert.equal(audits[0].ok, true);
});

test('runLocalOp on an unknown op is a named op_unknown — nothing runs, nothing audited', async () => {
  hubBridge._resetForTests();
  const audits = [];
  hubBridge.configure(makeDeps({ audit: (entry) => audits.push(entry) }).deps);

  const res = await hubBridge.runLocalOp('not.an.op', {}, { machineInstanceId: 'box-a', callerSessionId: 's1', via: 'relay:hub-1' });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'op_unknown');
  assert.deepEqual(audits, [], 'an unknown op never ran, so there is no row');
});

test('runLocalOp turns a thrown op into op_failed (never a rejection) and still audits it', async () => {
  hubBridge._resetForTests();
  const audits = [];
  hubBridge.configure(makeDeps({ audit: (entry) => audits.push(entry) }).deps);
  hubBridge.registerOp('wp1.boom', { tier: 'none', run: async () => { throw new Error('kaboom'); } });

  const res = await hubBridge.runLocalOp('wp1.boom', {}, { machineInstanceId: 'box-a', callerSessionId: 's1', via: 'relay:hub-1' });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'op_failed');
  assert.equal(res.error.message, 'kaboom');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].ok, false);
  assert.equal(audits[0].code, 'op_failed');
});

test('runLocalOp enforces MAX_IN_FLIGHT per machine — 5 concurrent, 4 run, the 5th is hub_busy', async () => {
  hubBridge._resetForTests();
  const gates = [];
  hubBridge.configure(makeDeps().deps);
  hubBridge.registerOp('wp1.hold', { tier: 'none', run: () => new Promise((resolve) => { gates.push(resolve); }) });

  const ctx = { machineInstanceId: 'box-a', callerSessionId: 's1', via: 'relay:hub-1' };
  const inFlight = [];
  for (let i = 0; i < 4; i += 1) inFlight.push(hubBridge.runLocalOp('wp1.hold', {}, ctx));

  const fifth = await hubBridge.runLocalOp('wp1.hold', {}, ctx);
  assert.equal(fifth.ok, false);
  assert.equal(fifth.error.code, 'hub_busy');
  assert.equal(gates.length, 4, 'only four runs started');

  for (const resolve of gates) resolve({ ok: true });
  const done = await Promise.all(inFlight);
  assert.equal(done.filter((r) => r.ok === true).length, 4, 'the four started runs all complete');

  // The bound is PER machine: a different actor id has its own four.
  const other = await hubBridge.runLocalOp('ping', {}, { machineInstanceId: 'box-b', callerSessionId: 's2', via: 'relay:hub-1' });
  assert.equal(other.ok, true, 'a different machine is not blocked by box-a\'s four');
});

// ---------------------------------------------------------------------------------------------
// The optional audit filter
// ---------------------------------------------------------------------------------------------

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

test('fs.put audits ONE row for chunk*3 + commit and one for a failed chunk; an op with no def.audit keeps one row per call', async () => {
  hubBridge._resetForTests();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-put-audit-'));
  try {
    const audits = [];
    hubBridge.configure(makeDeps({ audit: (entry) => audits.push(entry) }).deps);
    hubBridge.registerOp('wp0.noaudit', { tier: 'none', run: async () => ({ fine: true }) });
    hubBridge.registerOp('wp0.throwfilter', {
      tier: 'none',
      run: async () => ({ fine: true }),
      audit: () => { throw new Error('filter exploded'); },
    });
    registerHostOps(hubBridge, { dataDir: () => dir });

    const ctx = { machineInstanceId: MACHINE, callerSessionId: SESSION, via: 'relay:hub-1' };
    const bytes = crypto.randomBytes(PUT_CHUNK_BYTES * 2 + 10);
    const id = 'a'.repeat(32);
    const name = 'artifact.bin';
    const chunks = [
      bytes.subarray(0, PUT_CHUNK_BYTES),
      bytes.subarray(PUT_CHUNK_BYTES, PUT_CHUNK_BYTES * 2),
      bytes.subarray(PUT_CHUNK_BYTES * 2),
    ];
    let offset = 0;
    for (const slice of chunks) {
      const res = await hubBridge.runLocalOp('fs.put', {
        stage: 'chunk', uploadId: id, name, offset, data: slice.toString('base64'), chunkSha256: sha256(slice),
      }, ctx);
      assert.equal(res.ok, true, `the chunk at ${offset} ran: ${JSON.stringify(res)}`);
      assert.deepEqual(res.result, { received: offset + slice.length });
      offset += slice.length;
    }
    assert.deepEqual(audits, [], 'a SUCCESSFUL chunk writes no audit row');

    const commit = await hubBridge.runLocalOp('fs.put', {
      stage: 'commit', uploadId: id, name, size: bytes.length, sha256: sha256(bytes),
    }, ctx);
    assert.equal(commit.ok, true, JSON.stringify(commit));
    assert.equal(commit.result.path, path.join(dir, 'hub-inbox', SESSION, name));
    assert.equal(audits.length, 1, 'three successful chunks + a commit are exactly one audit row');
    assert.equal(audits[0].op, 'fs.put');
    assert.equal(audits[0].tier, 'exec', 'fs.put runs at tier exec');
    assert.equal(audits[0].ok, true);
    assert.equal(audits[0].code, '');

    // The other audited case: a FAILED chunk, carrying its own code.
    const bad = await hubBridge.runLocalOp('fs.put', {
      stage: 'chunk', uploadId: 'b'.repeat(32), name: 'bad.bin', offset: 0, data: 'AA==', chunkSha256: 'ff'.repeat(32),
    }, ctx);
    assert.equal(bad.ok, false);
    assert.equal(bad.error.code, 'chunk_sha256_mismatch');
    assert.equal(audits.length, 2);
    assert.equal(audits[1].ok, false);
    assert.equal(audits[1].code, 'chunk_sha256_mismatch');

    // An op with NO def.audit keeps the previous behavior exactly: one row per executed call.
    await hubBridge.runLocalOp('wp0.noaudit', {}, ctx);
    await hubBridge.runLocalOp('wp0.noaudit', {}, ctx);
    assert.equal(audits.length, 4, 'two more runs, two more rows');

    // A filter that THROWS cannot quiet the lane: the row is written.
    await hubBridge.runLocalOp('wp0.throwfilter', {}, ctx);
    assert.equal(audits.length, 5, 'a throw inside the filter fails closed (audit it)');
    assert.equal(audits[4].op, 'wp0.throwfilter');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    hubBridge._resetForTests();
  }
});

// ---------------------------------------------------------------------------------------------
// runLocalOp keeps
// the pair refusal's `tier`/`pendingId` riders, and the per-machine in-flight cap still holds at 4.
// ---------------------------------------------------------------------------------------------

test("runLocalOp keeps the pair refusal's tier and pendingId riders", async () => {
  hubBridge._resetForTests();
  hubBridge.configure(makeDeps().deps);
  const ctx = { machineInstanceId: 'box-a', callerSessionId: 's1', via: 'local-origin' };

  // The pair refusal createRelayOp throws (lib/hub-bridge-ops.js): code + tier + pendingId.
  hubBridge.registerOp('wp0.pairask', {
    tier: 'exec',
    run: async () => { throw Object.assign(new Error('x'), { code: 'hub_grant_required', tier: 'exec', pendingId: 'p1' }); },
  });
  const asked = await hubBridge.runLocalOp('wp0.pairask', {}, ctx);
  assert.deepEqual(asked, { ok: false, error: { code: 'hub_grant_required', message: 'x', tier: 'exec', pendingId: 'p1' } });

  // A throw with no riders keeps EXACTLY code + message — no new keys may be invented.
  hubBridge.registerOp('wp0.plain', { tier: 'none', run: async () => { throw new Error('plain boom'); } });
  const plain = await hubBridge.runLocalOp('wp0.plain', {}, ctx);
  assert.deepEqual(plain, { ok: false, error: { code: 'op_failed', message: 'plain boom' } });
  assert.deepEqual(Object.keys(plain.error), ['code', 'message']);

  // A NON-string rider is ignored too (still exactly code + message).
  hubBridge.registerOp('wp0.badrider', {
    tier: 'none',
    run: async () => { throw Object.assign(new Error('r'), { code: 'op_failed', tier: 7, pendingId: '' }); },
  });
  const bad = await hubBridge.runLocalOp('wp0.badrider', {}, ctx);
  assert.deepEqual(bad, { ok: false, error: { code: 'op_failed', message: 'r' } });
  assert.deepEqual(Object.keys(bad.error), ['code', 'message']);
});

test('meta: 6 concurrent runLocalOp calls on one machine — exactly 4 run, 2 answer hub_busy', async () => {
  hubBridge._resetForTests();
  const gates = [];
  hubBridge.configure(makeDeps().deps);
  hubBridge.registerOp('wp0.hold6', { tier: 'none', run: () => new Promise((resolve) => { gates.push(resolve); }) });

  const ctx = { machineInstanceId: 'box-a', callerSessionId: 's1', via: 'local-origin' };
  const inFlight = [];
  for (let i = 0; i < 6; i += 1) inFlight.push(hubBridge.runLocalOp('wp0.hold6', {}, ctx));
  assert.equal(gates.length, 4, 'only the first four runs started');

  for (const resolve of gates) resolve({ ok: true });
  const done = await Promise.all(inFlight);
  assert.equal(done.filter((r) => r.ok === true).length, 4, 'exactly four complete');
  assert.equal(done.filter((r) => r.ok === false && r.error.code === 'hub_busy').length, 2, 'two are refused hub_busy');
});

// ---------------------------------------------------------------------------------------------
// The chrome door's BOX
// LANE names its sender. The hub side of this marker is pinned in tests/hub-bridge-access.test.js
// — this is the sender half: the frame the door puts on the lane carries `source:'chrome-door'`.
// ---------------------------------------------------------------------------------------------

test("sender half: the chrome-door box lane frames source:'chrome-door'", async () => {
  const chromeDoorApi = require('../lib/api/chrome-door');
  const calls = [];
  chromeDoorApi._resetForTests();
  chromeDoorApi.configure({
    // Not the Chrome host: the lane under test is the one that frames the op to the machine that is.
    isHost: () => false,
    callBridge: async (options) => {
      calls.push(options);
      return { ok: true, result: { server: 'chrome-devtools', tools: [] } };
    },
  });
  try {
    const out = await chromeDoorApi.doorTools('session-on-a-box');
    assert.equal(out.ok, true);
    assert.equal(calls.length, 1, 'one op, one frame');
    assert.equal(calls[0].op, 'mcp.list');
    assert.equal(calls[0].callerSessionId, 'session-on-a-box');
    assert.equal(calls[0].source, 'chrome-door', 'the box lane states its sender');

    // The call lane states it too — the marker is the LANE's, not one op's.
    await chromeDoorApi.doorCall({ sessionId: 'session-on-a-box', tool: 'list_pages', args: {} });
    assert.equal(calls[1].op, 'mcp.call');
    assert.equal(calls[1].source, 'chrome-door');
  } finally {
    chromeDoorApi._resetForTests();
  }
});

// =================================================================================================
// The former `hub-bridge-refresh-once-bound` test file, folded in to stay under the test-file
// ceiling. Every case keeps its name; its fixtures and hooks are scoped to this describe.
//
// The hub bridge's caller-session miss refresh is NAMED and BOUNDED per machine.
//
// Today a miss on the caller-session check is worth one catalog refresh of that machine — but the
// refresh used to run on EVERY bridge call, so a session the hub's copy had dropped (a short list on
// the box) re-fetched the whole catalog about once a second for as long as the caller kept calling.
// This block pins the two facts that stop it:
//
//   two misses for the SAME machine inside the 5 s window refresh ONCE; the second is refused
//          `caller_session_not_on_machine` exactly as a second miss always was.
//   misses for TWO DIFFERENT machines each refresh their own machine once.
//   once the injected clock has moved past the window, a miss refreshes again.
//
// No server, no port, no db: the dispatcher is driven directly with an injected deps object, a
// recorded `send`, and a controllable clock (`now`).
// =================================================================================================

test.describe('hub-bridge-refresh-once-bound', () => {
  const MACHINE_B = 'box-instance-2';

  // A deps bag whose mirror resolver NEVER binds the caller to any machine (so every frame misses and
  // takes the refresh branch) and whose clock the test drives by hand.
  function missingDeps(state, overrides = {}) {
    return {
      selfIdentity: () => ({ instanceId: 'hub-instance-1', displayName: 'Hub Laptop' }),
      getMirrorSessionMachine: () => null,
      now: () => state.nowMs,
      refreshMachineCatalog: async (machineInstanceId) => {
        state.refreshes.push(machineInstanceId);
        return { ok: true };
      },
      ...overrides,
    };
  }

  test('two misses for one machine inside the window refresh once; the second is refused', async () => {
    hubBridge._resetForTests();
    const state = { nowMs: 100000, refreshes: [] };
    hubBridge.configure(missingDeps(state));
    const { frames, send } = recorder();

    const first = await hubBridge.handleRequest(linkFor(), requestFor({ rid: 'r1' }), send);
    assert.equal(first.ok, false);
    assert.equal(first.error.code, 'caller_session_not_on_machine');
    assert.deepEqual(state.refreshes, [MACHINE], 'the first miss refreshed the machine once');

    // Still inside the 5 s window: this miss must NOT re-fetch.
    state.nowMs += 1000;
    const second = await hubBridge.handleRequest(linkFor(), requestFor({ rid: 'r2' }), send);
    assert.equal(second.ok, false);
    assert.equal(second.error.code, 'caller_session_not_on_machine', 'the second miss is refused, never looped');
    assert.deepEqual(state.refreshes, [MACHINE], 'and no second refresh ran inside the window');
    assert.equal(frames.length, 2);
  });

  test('misses for two different machines each refresh their own machine once', async () => {
    hubBridge._resetForTests();
    const state = { nowMs: 200000, refreshes: [] };
    hubBridge.configure(missingDeps(state));
    const { send } = recorder();

    await hubBridge.handleRequest(linkFor(MACHINE), requestFor({ rid: 'r1' }), send);
    // A DIFFERENT machine is a different rate-limit key, so it refreshes even inside the window.
    await hubBridge.handleRequest(linkFor(MACHINE_B), requestFor({ rid: 'r2' }), send);

    assert.deepEqual(state.refreshes, [MACHINE, MACHINE_B], 'one refresh per machine, keyed by machine id');
  });

  test('after the 5 s window the injected clock lets a miss refresh again', async () => {
    hubBridge._resetForTests();
    const state = { nowMs: 300000, refreshes: [] };
    hubBridge.configure(missingDeps(state));
    const { send } = recorder();

    await hubBridge.handleRequest(linkFor(), requestFor({ rid: 'r1' }), send);
    assert.deepEqual(state.refreshes, [MACHINE]);

    // Exactly the window is enough: the guard is `now - last < 5000`, so 5000 ms re-opens the refresh.
    state.nowMs += 5000;
    await hubBridge.handleRequest(linkFor(), requestFor({ rid: 'r2' }), send);

    assert.deepEqual(state.refreshes, [MACHINE, MACHINE], 'past the window a miss refreshes again');
  });

  // ---------------------------------------------------------------------------------------------
  // Unlisted shapes: the window is on the START, the record survives a fault, and an empty machine is
  // never recorded.
  // ---------------------------------------------------------------------------------------------

  test('the rate limit is on the START of a refresh: a refresh that runs past its deadline still blocks the next', async () => {
    hubBridge._resetForTests();
    const state = { nowMs: 400000, refreshes: [] };
    const timers = new Map();
    let seq = 0;
    // A refresh that never settles; the request deadline is the only thing that ends the race. The
    // deadline timer is fired from the outside so `handleRequest` resolves promptly.
    hubBridge.configure(missingDeps(state, {
      refreshMachineCatalog: () => { state.refreshes.push(MACHINE); return new Promise(() => {}); },
      setTimeoutFn: (fn) => { const id = ++seq; timers.set(id, fn); return id; },
      clearTimeoutFn: (id) => { timers.delete(id); },
    }));
    const { send } = recorder();

    const pending = hubBridge.handleRequest(linkFor(), requestFor({ rid: 'r1' }), send);
    await new Promise((resolve) => setImmediate(resolve));
    for (const fn of [...timers.values()]) fn();
    await pending;
    assert.deepEqual(state.refreshes, [MACHINE], 'the first miss started one refresh');

    // The first refresh never settled, but its START was recorded — the next call inside the window
    // must NOT stack a second fetch on top of it.
    state.nowMs += 1000;
    await hubBridge.handleRequest(linkFor(), requestFor({ rid: 'r2' }), send);
    assert.deepEqual(state.refreshes, [MACHINE], 'a refresh still in flight is not restarted');
  });

  test('a THROWING refresh is still rate limited: a fault counts as the one attempt for the window', async () => {
    hubBridge._resetForTests();
    const state = { nowMs: 500000, refreshes: [] };
    hubBridge.configure(missingDeps(state, {
      refreshMachineCatalog: () => { state.refreshes.push(MACHINE); throw new Error('catalog exploded'); },
    }));
    const { frames, send } = recorder();

    const first = await hubBridge.handleRequest(linkFor(), requestFor({ rid: 'r1' }), send);
    assert.equal(first.error.code, 'caller_session_not_on_machine', 'a fault reads as "no refresh"');

    state.nowMs += 1000;
    await hubBridge.handleRequest(linkFor(), requestFor({ rid: 'r2' }), send);
    assert.deepEqual(state.refreshes, [MACHINE], 'the fault still consumed the window, so no retry storm');
    assert.equal(frames.length, 2);
  });

  test('an empty machine identity never refreshes and records nothing', async () => {
    hubBridge._resetForTests();
    const state = { nowMs: 600000, refreshes: [] };
    hubBridge.configure(missingDeps(state));
    const { frames, send } = recorder();

    // No machine identity on the link: there is no catalog to refresh, so the refresh dep is never hit
    // (and the call is refused exactly as before).
    await hubBridge.handleRequest({ kind: 'control' }, requestFor({ rid: 'r1' }), send);
    assert.equal(frames[0].error.code, 'caller_session_not_on_machine');
    assert.deepEqual(state.refreshes, [], 'an id-less link refreshes nothing');
  });

  test('the sweep keeps the map bounded: a stale machine entry does not block a much later refresh', async () => {
    hubBridge._resetForTests();
    const state = { nowMs: 700000, refreshes: [] };
    hubBridge.configure(missingDeps(state));
    const { send } = recorder();

    await hubBridge.handleRequest(linkFor(MACHINE), requestFor({ rid: 'r1' }), send);

    // Two minutes later (past the 60 s sweep age and the 5 s window) both a NEW machine's insert and
    // this machine's own miss refresh again — the stale entries left nothing behind.
    state.nowMs += 120000;
    await hubBridge.handleRequest(linkFor(MACHINE_B), requestFor({ rid: 'r2' }), send);
    await hubBridge.handleRequest(linkFor(MACHINE), requestFor({ rid: 'r3' }), send);

    assert.deepEqual(state.refreshes, [MACHINE, MACHINE_B, MACHINE], 'no stale rate-limit entry outlives the sweep');
  });
});
