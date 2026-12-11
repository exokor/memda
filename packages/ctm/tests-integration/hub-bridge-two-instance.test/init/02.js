'use strict';
const S = require('../state');
const pwaitFor = require('../parts/01-wait-for');
const assert = require('node:assert/strict');
const BRIDGE_HUB_ID = 'bridge-hub';
const BRIDGE_A_ID = 'bridge-box-a';
const BRIDGE_B_ID = 'bridge-box-b';
const BRIDGE_POOL_ID = 'bridge-pool';
const BRIDGE_POOL_SECRET = 'ctmpool1_bridge.current';
const BRIDGE_A_SESSION = 'bridge-session-on-box-a';
const BRIDGE_B_SESSION = '5e55ea47-5e55-834e-88f5-8903468fc5b2';



/* ================================================================================================
 * The
 * THREE-INSTANCE proof of the pool-wide memory read — hub H plus boxes A and B, H holding the
 * CONTROL links, every member answering from its OWN brain.
 *
 * WHY THIS BLOCK IS IN-PROCESS. The three read-through instances below are three DIFFERENT
 * `createPopulationReadthrough()` singletons, each wired to its OWN stub co-located Memda through the
 * read-through's existing `memdaClient` dependency (lib/population-readthrough.js `memdaClient()` ->
 * `deps.memda`; lib/population-member-read.js `createServeOwnBrain`). That is the one thing the
 * child-process half of this file above cannot express: a fixture cannot reach into a spawned CTM to
 * inject `deps.memda` per instance, and the module-level singleton would have to serve all three.
 *
 * The LINKS are the production lane, wired the way this file's own harness builds them — a hub-dialed
 * CONTROL link, the frame vocabulary, and the identity rule that the LINK, never the body, names the
 * caller:
 *   A  lib/hub-bridge-box.js `call({op, machine})`  — a real frame on the CONTROL socket A holds
 *      -> lib/hub-bridge.js `handleRequest` (`machineInstanceId` from the link)
 *      -> the registered op (`population.member_read`, or `relay.population.member_read`)
 *      -> lib/hub-bridge-ops.js `createRelayOp` (name resolution, the PAIR decision, the forward)
 *      -> the peer leg (the test's `forward`: the one seam a HTTP POST would occupy)
 *      -> lib/api/hub-bridge.js `handleRelay` on the target (version, RELAYABLE_OPS, actor,
 *         the TARGET's OWN `never` veto) and the target's read-through.
 *
 * The only thing the peer leg substitutes for is the TCP POST itself; the two production deps the
 * proof does not drive are named where they are used (`bridgePeerLeg`).
 * ============================================================================================== */

{ const __split_t = require('node:events'); S.EventEmitter = __split_t.EventEmitter; }
S.readthroughModule = require('../../../lib/population-readthrough');
S.hubBridge = require('../../../lib/hub-bridge');
S.hubBridgeApi = require('../../../lib/api/hub-bridge');
S.hubBridgeBox = require('../../../lib/hub-bridge-box');
S.populationOps = require('../../../lib/hub-bridge-population-ops');
S.hubBridgeOps = require('../../../lib/hub-bridge-ops');




S.BRIDGE_IDS = [BRIDGE_HUB_ID, BRIDGE_A_ID, BRIDGE_B_ID];




// The fixture rows each instance's OWN co-located Memda answers with (the brief's shape).
S.BRIDGE_MEMORY_ROWS = Object.freeze({
  [BRIDGE_HUB_ID]: Object.freeze(['h1', 'shared']),
  [BRIDGE_A_ID]: Object.freeze(['a1', 'shared']),
  [BRIDGE_B_ID]: Object.freeze(['b1']),
});
S.bridgePool = {
  poolId: () => BRIDGE_POOL_ID,
  isMember: (id) => S.BRIDGE_IDS.includes(String(id)),
  isCurrent: (token) => token === BRIDGE_POOL_SECRET,
};

S.bridgeTmp = '';

/** The CONTROL socket H dialled into A: it records the frames and pumps them into H's dispatcher. */
S.BridgePumpSocket = class BridgePumpSocket extends S.EventEmitter {
  constructor() {
    super();
    this.sent = [];
    this.readyState = 1;
  }

  send(raw) {
    const frame = JSON.parse(raw);
    this.sent.push(frame);
    void S.hubBridge.handleRequest(
      { machineInstanceId: BRIDGE_A_ID, machineName: 'bridge box-a', kind: 'control' },
      frame,
      (reply) => S.hubBridgeBox.noteResponse(reply),
    );
  }

  close() {
    this.readyState = 3;
    this.emit('close');
  }
};

S.test('box A fans out over the link and the relay — H answers h1/shared, B answers b1 through relay.population.member_read', async () => {
  const state = pwaitFor.bridgeHarness();
  const res = await state.instances[BRIDGE_A_ID].handleRead(pwaitFor.bridgeLocalCaller(), pwaitFor.bridgeFanoutBody());

  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.equal(res.body.scope, 'members');
  // Registry order, one entry per OTHER enabled member, this machine never asked for its own brain.
  assert.deepEqual(res.body.members.map((member) => member.instanceId), [BRIDGE_HUB_ID, BRIDGE_B_ID]);
  const members = pwaitFor.bridgeById(res.body.members);
  assert.equal(members[BRIDGE_HUB_ID].ok, true, JSON.stringify(members[BRIDGE_HUB_ID]));
  assert.deepEqual(members[BRIDGE_HUB_ID].result.results.map((row) => row.id), ['h1', 'shared'], "H's OWN rows");
  assert.equal(members[BRIDGE_B_ID].ok, true, JSON.stringify(members[BRIDGE_B_ID]));
  assert.deepEqual(members[BRIDGE_B_ID].result.results.map((row) => row.id), ['b1'], "B's OWN rows");
  // Each leg was served by ITS OWN co-located Memda (never one shared brain).
  assert.equal(state.asks[BRIDGE_HUB_ID].length, 1);
  assert.equal(state.asks[BRIDGE_B_ID].length, 1);
  assert.deepEqual(state.asks[BRIDGE_A_ID], [], 'A never asked itself for its own brain');

  // 1: B's leg travelled as `relay.population.member_read` THROUGH H, while H's own leg went
  // straight down the CONTROL link as the member read.
  const frames = state.socket.sent.map((frame) => frame.op);
  assert.deepEqual(frames.sort(), ['population.member_read', 'relay.population.member_read']);
  const relayFrame = state.socket.sent.find((frame) => frame.op === 'relay.population.member_read');
  assert.deepEqual(relayFrame.args, { target: BRIDGE_B_ID, args: { v: 1, operation: 'memory.search', payload: { query: 'orion', limit: 5 } } });

  // …and H both FORWARDED it (the peer leg) and recorded it in its OWN audit.
  assert.equal(state.forwarded.length, 1);
  assert.equal(state.forwarded[0].pathname, '/api/hub-bridge/relay');
  assert.equal(state.forwarded[0].machine.instanceId, BRIDGE_B_ID);
  assert.ok(
    state.auditRows.some((row) => row.op === 'relay.population.member_read' && row.machineId === BRIDGE_A_ID && row.ok === true),
    `H audited the relayed leg: ${JSON.stringify(state.auditRows)}`,
  );
});

S.test('the hub itself fans out over the local-origin lane and gets A and B, each from its own brain', async () => {
  const state = pwaitFor.bridgeHarness({ role: 'hub' });
  const res = await state.instances[BRIDGE_HUB_ID].handleRead(pwaitFor.bridgeLocalCaller(), pwaitFor.bridgeFanoutBody());

  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.members.map((member) => member.instanceId), [BRIDGE_A_ID, BRIDGE_B_ID]);
  const members = pwaitFor.bridgeById(res.body.members);
  assert.deepEqual(members[BRIDGE_A_ID].result.results.map((row) => row.id), ['a1', 'shared']);
  assert.deepEqual(members[BRIDGE_B_ID].result.results.map((row) => row.id), ['b1']);
  assert.equal(state.asks[BRIDGE_HUB_ID].length, 0, 'a coordinator never asks for its own brain');

  // A coordinator DIALS its members: both legs run the relay op LOCALLY (`via: 'local-origin'`),
  // so no frame crosses a CONTROL link that this machine does not hold.
  assert.ok(
    state.auditRows.filter((row) => row.op === 'relay.population.member_read' && row.via === 'local-origin' && row.ok === true).length >= 2,
    `both legs ran locally as the pool-member origin: ${JSON.stringify(state.auditRows)}`,
  );
  assert.equal(state.forwarded.length, 2, 'one peer leg per member');
});

S.test('with B unreachable the fan-out names it inside the leg deadline, and H still answers', async () => {
  const state = pwaitFor.bridgeHarness({ deadTargetId: BRIDGE_B_ID });
  // The stopped target never answers, so the only way B's leg can come back at all is the 500 ms leg
  // deadline firing: a returned, named gap IS the deadline proof (no wall-clock assertion).
  const res = await state.instances[BRIDGE_A_ID].handleRead(pwaitFor.bridgeLocalCaller(), pwaitFor.bridgeFanoutBody({ deadlineMs: 500 }));

  assert.equal(res.status, 200, JSON.stringify(res.body));
  const members = pwaitFor.bridgeById(res.body.members);
  assert.equal(members[BRIDGE_HUB_ID].ok, true, 'the reachable member still answers');
  assert.equal(members[BRIDGE_B_ID].ok, false, 'the stopped member is a NAMED gap, not a hang');
  assert.ok(typeof members[BRIDGE_B_ID].code === 'string' && members[BRIDGE_B_ID].code, JSON.stringify(members[BRIDGE_B_ID]));
});

S.test('box A reads a session that lives ONLY on B through the relay (relay.session.read)', async () => {
  const state = pwaitFor.bridgeHarness();
  const verdict = await S.hubBridgeBox.call({
    callerSessionId: BRIDGE_A_SESSION,
    op: 'session.read',
    args: { ref: BRIDGE_B_SESSION },
    machine: BRIDGE_B_ID,
  });

  assert.equal(verdict.ok, true, JSON.stringify(verdict));
  assert.equal(verdict.result.session.id, BRIDGE_B_SESSION);
  assert.equal(verdict.result.session.machine, 'bridge box-b', 'the answer is labelled with the machine that served it');
  assert.deepEqual(verdict.result.messages.map((message) => message.text), ['a note that lives only on B']);

  // The frame A put on the wire is the RELAY form, and H forwarded it to B over the peer leg: the
  // target route saw `relay:H` and the actor A — never a body-supplied identity.
  assert.equal(state.socket.sent.length, 1);
  assert.equal(state.socket.sent[0].op, 'relay.session.read');
  assert.deepEqual(state.socket.sent[0].args, { target: BRIDGE_B_ID, args: { ref: BRIDGE_B_SESSION } });
  assert.equal(state.relayBodies.length, 1);
  assert.equal(state.relayBodies[0].op, 'session.read');
  assert.equal(state.relayBodies[0].actor.machineInstanceId, BRIDGE_A_ID);
  assert.equal(state.relayBodies[0].via.hubInstanceId, BRIDGE_HUB_ID);
});

S.test('box A asks box B for machine.diagnostics and gets B\'s instanceId, sections and no credential key', async () => {
  const state = pwaitFor.bridgeHarness();
  const verdict = await S.hubBridgeBox.call({
    callerSessionId: BRIDGE_A_SESSION,
    op: 'machine.diagnostics',
    args: {},
    machine: BRIDGE_B_ID,
  });

  assert.equal(verdict.ok, true, JSON.stringify(verdict));
  assert.equal(verdict.result.instanceId, BRIDGE_B_ID, 'the snapshot names the machine that produced it');
  assert.ok(verdict.result.sections && typeof verdict.result.sections === 'object', JSON.stringify(verdict.result));
  assert.equal(verdict.result.sections.process.ok, true);
  // A credential-named key is dropped recursively, and no token/secret key survives anywhere.
  const keys = pwaitFor.bridgeKeys(verdict.result);
  assert.deepEqual(keys.filter((key) => /token|secret|bearer|password|authorization/i.test(key)), []);
  assert.equal(state.socket.sent[0].op, 'relay.machine.diagnostics');
});

S.test('a target trust policy `never` on B for actor A refuses the member read at B', async () => {
  const state = pwaitFor.bridgeHarness({ trustFor: (actorId) => (actorId === BRIDGE_A_ID ? 'never' : 'ask') });
  const res = await state.instances[BRIDGE_A_ID].handleRead(pwaitFor.bridgeLocalCaller(), pwaitFor.bridgeFanoutBody());

  assert.equal(res.status, 200, JSON.stringify(res.body));
  const members = pwaitFor.bridgeById(res.body.members);
  assert.equal(members[BRIDGE_HUB_ID].ok, true, 'the member with no veto still answers');
  assert.equal(members[BRIDGE_B_ID].ok, false, `B's own veto must refuse the leg: ${JSON.stringify(members[BRIDGE_B_ID])}`);
  assert.equal(members[BRIDGE_B_ID].code, 'relay_denied_by_target');
  // The veto ran on B's relay route: nothing was served from B's brain for this leg.
  assert.equal(state.asks[BRIDGE_B_ID].length, 0, 'a vetoed leg never reaches the target read-through');
});