'use strict';
// @test-inputs: ../lib/owner-asks-hub.js ../lib/owner-asks.js ../lib/owner-asks-decide.js ../lib/owner-ask-decision-outbox.js ../lib/api/owner-asks.js ../lib/approval-attention-state.js

// The server half of the owner-ask reach and decide paths.
//
// A — ONE reach verdict for a machine row: `live` while the control link is not stale (a machine
// whose frames are arriving is LIVE, whatever a direct-dial probe says — the K8s lease-node rule), else
// `offline` when the registry names a KNOWN non-`reachable` health, else `link_down`. A machine with NO
// set at all has no control link to read, so the registry health is the only evidence: `reachable` ⇒
// `live`, a KNOWN non-reachable health ⇒ `offline`, and no reading ⇒ `link_down`.
// `reachVerdict` is a PURE function with every reader injected, so its whole truth table is pinned
// without a store; the hub's own wiring (`reachOf`, `notDeliverableNow`, and the `reach` field on every
// `machines[]` row) is the SAME verdict, pinned against `isStale`'s deliberately-different absent-set
// semantics (`isStale` stays "a set that exists", the verdict falls back to health for an absent
// set rather than calling it stale).
//
// B — the decide GATE and the OUTBOX through the REAL outbox, hub, decider and boot sink
// wrapper: a LIVE link always dials even when the probe says non-reachable; a decision queued
// while stale drains on the first live frame even while health stays non-reachable; a failed
// attempt records `lastAttempt:{at, code}` on the held entry.
//
// C — Allow/Deny on a classifier escalation through the REAL producer and the REAL decide route:
// `pending_review` + a positive `decisionRowId` offers allow/deny/open and is answered by the
// phone's OWN resolver (`resolveHuman`), never the executor; every other kind is unchanged.
//
// DI only: no server, no port, no db, no clock.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createOwnerAskHub, reachVerdict } = require('../lib/owner-asks-hub');
const { HEALTH_STATES } = require('../lib/machine-registry');
const ownerAsks = require('../lib/owner-asks');
const { createOwnerAskDecider } = require('../lib/owner-asks-decide');
const { createDecisionOutbox } = require('../lib/owner-ask-decision-outbox');
const {
  statusForApprovalResolveResult,
  publicApprovalResolveBody,
  approvalResolveResultIsTerminal,
} = require('../lib/runtime-approval-resolve-contract');
const ownerAsksApi = require('../lib/api/owner-asks');

const SELF = 'hub-a';
const BOX = 'box-b';
const REQ = Object.freeze({ method: 'POST', url: '/api/owner-asks/decide', headers: {} });
const BROWSER = () => ({ ok: true, client: 'browser:cors' });

// ---------------------------------------------------------------------------------------------
// reachVerdict — the pure truth table
// ---------------------------------------------------------------------------------------------

test('a live link reads live for every health value, and for no verdict at all', () => {
  for (const health of [...HEALTH_STATES, '']) {
    const verdict = reachVerdict({ machine: BOX, self: SELF, isStale: () => false, hasSet: () => true, healthOf: () => health });
    assert.equal(verdict, 'live', `live link + health ${JSON.stringify(health)} reads live`);
  }
});

test('a stale link reads offline on a KNOWN non-reachable health, else link_down', () => {
  for (const health of HEALTH_STATES) {
    const verdict = reachVerdict({ machine: BOX, self: SELF, isStale: () => true, hasSet: () => true, healthOf: () => health });
    assert.equal(verdict, health === 'reachable' ? 'link_down' : 'offline',
      `stale link + health ${health} reads ${health === 'reachable' ? 'link_down' : 'offline'}`);
  }
  // '' is "no verdict at all" — the registry never reported this machine — which is NOT offline.
  assert.equal(reachVerdict({ machine: BOX, self: SELF, isStale: () => true, hasSet: () => true, healthOf: () => '' }), 'link_down');
});

test('an ABSENT set falls back to health — reachable reads live, a known non-reachable one offline, no verdict link_down', () => {
  // `isStale` says false for a machine this hub never framed (that is its contract). With NO set at
  // all the control link carried nothing, so the registry health is the only evidence left:
  // a `reachable` probe is LIVE, a KNOWN non-reachable health is offline, and no reading is link_down.
  const absent = { machine: BOX, self: SELF, isStale: () => false, hasSet: () => false };
  assert.equal(reachVerdict({ ...absent, healthOf: () => 'reachable' }), 'live',
    'never framed + a reachable probe reads live');
  assert.equal(reachVerdict({ ...absent, healthOf: () => 'unreachable' }), 'offline',
    'never framed + a known non-reachable health reads offline');
  assert.equal(reachVerdict({ ...absent, healthOf: () => '' }), 'link_down',
    'never framed + no verdict reads link_down');
  // A LIVE frame (set exists, not stale) wins regardless — proof `hasSet` never overrides a real link.
  assert.equal(reachVerdict({ machine: BOX, self: SELF, isStale: () => false, hasSet: () => true, healthOf: () => 'unreachable' }), 'live');
  // A set that EXISTS and is STALE keeps the old rule: the health only breaks the tie (never `live`).
  assert.equal(reachVerdict({ machine: BOX, self: SELF, isStale: () => true, hasSet: () => true, healthOf: () => 'reachable' }), 'link_down');
});

test('this machine is always live to itself, whatever its own link or health says', () => {
  assert.equal(reachVerdict({ machine: SELF, self: SELF, isStale: () => true, hasSet: () => false, healthOf: () => 'unreachable' }), 'live');
  assert.equal(reachVerdict({ machine: SELF, self: SELF, isStale: () => true, hasSet: () => true, healthOf: () => 'unreachable' }), 'live');
});

test('reachVerdict: readers are optional — an unwired reader takes the conservative branch, never throws', () => {
  // No readers at all: `hasSet` defaults true and `isStale` defaults true → stale; `healthOf` defaults ''
  // → link_down. A caller that wires nothing gets a sane verdict rather than a TypeError.
  assert.equal(reachVerdict({ machine: BOX, self: SELF }), 'link_down');
  // A throwing reader must NOT escape: the hub wraps its readers, but the pure helper guards the type.
  assert.equal(reachVerdict({ machine: BOX, self: SELF, isStale: 'not-a-fn', hasSet: 'not-a-fn', healthOf: 42 }), 'link_down');
});

// ---------------------------------------------------------------------------------------------
// The hub's own wiring — `reachOf`, `notDeliverableNow` and the `reach` row field are ONE verdict
// ---------------------------------------------------------------------------------------------

function frameFor(machine, overrides = {}) {
  return { type: 'owner-asks', machine, machineName: `name-${machine}`, bootId: 'boot-1', seq: 1, at: 0, asks: [], truncated: false, ...overrides };
}

function makeHealthHub(initialRows = []) {
  const listeners = [];
  let rows = initialRows;
  const hub = createOwnerAskHub({
    selfInstanceId: () => SELF,
    localSnapshot: () => null,
    catalogRows: () => [],
    broadcastToBrowsers: () => {},
    now: () => 777,
    log: () => {},
    machineHealthList: () => rows,
    onHealthTransition: (fn) => { listeners.push(fn); return () => { const at = listeners.indexOf(fn); if (at >= 0) listeners.splice(at, 1); }; },
  });
  return { hub, setRows: (next) => { rows = next; }, emit: (event) => { for (const fn of listeners.slice()) fn(event); } };
}

test('reachOf / notDeliverableNow / machines[].reach are the SAME verdict across a live→stale edge', () => {
  const w = makeHealthHub([[BOX, 'reachable']]);
  w.hub.noteFrame(BOX, frameFor(BOX));
  const rowOf = () => w.hub.merged().machines.find((m) => m.machine === BOX);

  assert.equal(w.hub.reachOf(BOX), 'live');
  assert.equal(rowOf().reach, 'live');
  assert.equal(w.hub.notDeliverableNow(BOX), false, 'live ⇒ deliverable');

  // The link drops: link_down (the health probe is still `reachable`).
  w.hub.noteLinkDown(BOX);
  assert.equal(w.hub.reachOf(BOX), 'link_down');
  assert.equal(rowOf().reach, 'link_down');
  assert.equal(w.hub.notDeliverableNow(BOX), true, 'not live ⇒ not deliverable');

  // The probe then says unreachable: offline.
  w.emit({ instanceId: BOX, from: 'reachable', to: 'unreachable', cause: 'probe', at: 5 });
  assert.equal(w.hub.reachOf(BOX), 'offline');
  assert.equal(rowOf().reach, 'offline');

  // A frame arrives again: live, whatever the probe still says (first-hand evidence).
  w.hub.noteFrame(BOX, frameFor(BOX, { seq: 2 }));
  assert.equal(w.hub.reachOf(BOX), 'live');
  assert.equal(rowOf().reach, 'live');
  assert.equal(w.hub.notDeliverableNow(BOX), false);
});

test('every machines[] row carries reach, and only a wired hub carries health', () => {
  const wired = makeHealthHub([[BOX, 'reachable']]);
  wired.hub.noteFrame(BOX, frameFor(BOX));
  const wiredRow = wired.hub.merged().machines.find((m) => m.machine === BOX);
  assert.equal(wiredRow.reach, 'live');
  assert.equal(wiredRow.health, 'reachable', 'a wired hub keeps the registry verdict alongside reach');

  const bare = createOwnerAskHub({
    selfInstanceId: () => SELF, localSnapshot: () => null, catalogRows: () => [],
    broadcastToBrowsers: () => {}, now: () => 777, log: () => {},
  });
  bare.noteFrame(BOX, frameFor(BOX));
  const bareRow = bare.merged().machines.find((m) => m.machine === BOX);
  assert.equal(bareRow.reach, 'live', 'reach is unconditional — an unwired hub still reports the link verdict');
  assert.equal('health' in bareRow, false, 'health needs the registry reader');
});

// =============================================================================================
// The queue gate and the outbox, through the real outbox/hub/decider/sink. `healthRows` wires the hub
// to a fake registry list (`[[instanceId, health], …]`), so the queue gate reads `notDeliverableNow`
// (the ONE reach verdict) exactly as the boot wires it (lib/api/owner-asks.js).
// =============================================================================================

const flush = () => new Promise((resolve) => setImmediate(resolve));

function outboxFrame(machine, { bootId = 'boot-1', seq = 1, asks = [] } = {}) {
  return { type: 'owner-asks', machine, machineName: 'Box B', bootId, seq, at: 0, asks, truncated: false };
}

function outboxAsk(machine, id) {
  return { id, kind: 'access', machine, machineName: 'Box B', sessionId: '', sessionLabel: '', title: id, detail: '', createdAt: 1, expiresAt: null, actions: ['allow', 'deny', 'open'], ref: { pendingId: id, tier: 'exec', callerMachine: machine, callerSessionId: 'sess-b' } };
}

function makeWorld({ healthRows = null } = {}) {
  let clock = 1_700_000_000_000;
  let respond = () => ({ ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ ok: true, state: 'resolved' }) });
  const forwarded = [];
  const outbox = createDecisionOutbox({
    now: () => clock,
    log: () => {},
    onChange: (machine) => { if (hub) hub.onLocalChange(); },
  });
  let hub = null;
  hub = createOwnerAskHub({
    selfInstanceId: () => SELF,
    localSnapshot: () => null,
    catalogRows: () => [],
    broadcastToBrowsers: () => {},
    queuedFor: (machine) => outbox.pendingFor(machine),
    now: () => clock,
    log: () => {},
    ...(healthRows ? { machineHealthList: () => healthRows } : {}),
  });
  const decider = createOwnerAskDecider({
    selfInstanceId: () => SELF,
    ownerAuthOf: BROWSER,
    localSnapshot: () => ({ machine: SELF, asks: [] }),
    merged: () => hub.merged(),
    outbox,
    // The boot wires the queue gate to the hub's ONE reach verdict. With no registry reader that
    // is `isStale` verbatim; with one, it is `notDeliverableNow` (a live link wins over the probe).
    isStale: healthRows ? (machine) => hub.notDeliverableNow(machine) : (machine) => hub.isStale(machine),
    setOf: (machine) => hub.setOf(machine),
    catalog: { resolveForwardTarget: () => ({ ok: true, machineName: 'Box B', machine: { instanceId: BOX, url: 'http://box-b.test' }, proxy: {} }) },
    forwardMachineHttp: async (input) => { forwarded.push(input); return respond(input); },
    statusFor: statusForApprovalResolveResult,
    publicResolveBody: publicApprovalResolveBody,
    log: () => {},
  });
  return {
    outbox, hub, decider, forwarded,
    sink: ownerAsksApi.ownerAskSink(hub, decider),
    setForward: (fn) => { respond = fn; },
  };
}

test('a decide on a LIVE link with a non-reachable health DIALS — it is never queued', async () => {
  const w = makeWorld({ healthRows: [[BOX, 'unreachable']] });
  const ask = outboxAsk(BOX, 'access:p1');
  w.hub.noteFrame(BOX, outboxFrame(BOX, { asks: [ask] }));
  assert.equal(w.hub.reachOf(BOX), 'live', 'the link is live — first-hand evidence beats the probe');
  assert.equal(w.hub.notDeliverableNow(BOX), false);

  const answer = await w.decider.decide({ req: REQ, body: { machine: BOX, id: 'access:p1', decision: 'allow' } });
  assert.equal(answer.status, 200, 'the forward answered 200 — it dialled');
  assert.equal(w.forwarded.length, 1, 'the click was forwarded, not held');
  assert.equal(w.outbox.pendingFor(BOX).length, 0, 'nothing was queued');
});

test('a decision queued while stale drains on the first live frame even while health stays non-reachable', async () => {
  const w = makeWorld({ healthRows: [[BOX, 'unreachable']] });
  const ask = outboxAsk(BOX, 'access:p1');
  w.hub.noteFrame(BOX, outboxFrame(BOX, { asks: [ask] }));
  w.hub.noteLinkDown(BOX);
  assert.equal(w.hub.reachOf(BOX), 'offline', 'stale + a known non-reachable health is offline');
  const queued = await w.decider.decide({ req: REQ, body: { machine: BOX, id: 'access:p1', decision: 'allow' } });
  assert.equal(queued.status, 202, 'queued while the link is down');
  assert.equal(w.outbox.pendingFor(BOX).length, 1);

  // The link comes back — the SAME health ('unreachable'), only the box's frame arrives.
  assert.equal(w.sink.noteFrame(BOX, outboxFrame(BOX, { asks: [ask] })), true);
  await flush();
  await flush();
  assert.equal(w.hub.reachOf(BOX), 'live', 'the live frame wins, whatever the probe still says');
  assert.equal(w.forwarded.length, 1, 'the held decision drained exactly once');
  assert.equal(w.outbox.pendingFor(BOX).length, 0);
});

test('a drain whose forward fails a transport 503 leaves lastAttempt:{at, code} on the pendingFor row', async () => {
  const w = makeWorld();
  const ask = outboxAsk(BOX, 'access:p1');
  w.hub.noteFrame(BOX, outboxFrame(BOX, { asks: [ask] }));
  w.hub.noteLinkDown(BOX);
  assert.equal((await w.decider.decide({ req: REQ, body: { machine: BOX, id: 'access:p1', decision: 'allow' } })).status, 202);
  assert.equal('lastAttempt' in w.outbox.pendingFor(BOX)[0], false, 'no attempt yet ⇒ no lastAttempt key');

  // The link returns, but the forward answers a transport 503: the entry is requeued with its attempt.
  w.setForward(() => ({ ok: true, status: 503, contentType: 'application/json', text: JSON.stringify({ ok: false, error: 'machine_unreachable' }) }));
  w.sink.noteFrame(BOX, outboxFrame(BOX, { asks: [ask] }));
  await flush();
  await flush();

  const row = w.outbox.pendingFor(BOX)[0];
  assert.ok(row, 'the entry is still held after the failed attempt');
  assert.equal(row.lastAttempt.code, 'machine_unreachable', 'the transport code is recorded');
  assert.equal(typeof row.lastAttempt.at, 'number');
  assert.equal(w.forwarded.length, 1, 'it was attempted exactly once this round');
});

// =============================================================================================
// The PRODUCER and the DECIDE route.
// =============================================================================================

test('a pending_review with a positive decisionRowId offers allow/deny/open and rides ref.decisionRowId', () => {
  const review = (state) => ownerAsks.approvalAsks({
    machine: 'm', machineName: 'n', sessions: [{ id: 's1' }],
    attentionFrame: () => ({ seq: 1, state: { kind: 'pending_review', state: 'waiting', requestId: 'shadow:1', actionable: false, label: 'Bash', ...state } }),
  }).items[0];

  const withRow = review({ decisionRowId: 42 });
  assert.deepEqual(withRow.actions, ['allow', 'deny', 'open']);
  assert.equal(withRow.ref.decisionRowId, 42, 'the resolver id rides the ref');
  assert.equal(withRow.ref.attentionKind, 'pending_review');

  // NO positive safe integer ⇒ still open-only, and no ref key — `actions` and `ref` never disagree.
  for (const decisionRowId of [undefined, null, 0, -3, 2.5, '7']) {
    const item = review({ decisionRowId });
    assert.deepEqual(item.actions, ['open'], `pending_review decisionRowId=${JSON.stringify(decisionRowId)} is open-only`);
    assert.equal('decisionRowId' in item.ref, false, 'no resolver id ⇒ no ref key');
  }
});

test('hook_park / delivery_blocked / recovered keep their earlier actions (capabilities agree with `actionable`)', () => {
  const item = (state) => ownerAsks.approvalAsks({
    machine: 'm', machineName: 'n', sessions: [{ id: 's1' }],
    attentionFrame: () => ({ seq: 1, state: { state: 'waiting', requestId: 'ap-x', ...state } }),
  }).items[0];
  // hook_park is decidable from a hub even though `actionable` is false (the disposition is in the terminal).
  assert.deepEqual(item({ kind: 'hook_park', actionable: false }).actions, ['allow', 'deny', 'open']);
  // delivery_blocked / recovered are `actionable === true` — their Allow/Deny came from that flag before too.
  assert.deepEqual(item({ kind: 'delivery_blocked', actionable: true }).actions, ['allow', 'deny', 'open']);
  assert.deepEqual(item({ kind: 'recovered', actionable: true, actionSurface: 'recovery' }).actions, ['allow', 'deny', 'open']);
  // A non-actionable delivery_blocked/recovered stays open-only (unchanged).
  assert.deepEqual(item({ kind: 'delivery_blocked', actionable: false }).actions, ['open']);
  assert.deepEqual(item({ kind: 'recovered', actionable: false, actionSurface: 'recovery' }).actions, ['open']);
  // A native approval is decided by `actionable`, still.
  assert.deepEqual(item({ kind: 'native', actionable: true }).actions, ['allow', 'deny', 'open']);
  assert.deepEqual(item({ kind: 'native', actionable: false }).actions, ['open']);
});

function approvalItem(overrides = {}) {
  return {
    id: 'approval:req-1', kind: 'approval', machine: SELF, machineName: 'Hub A', sessionId: 'sess-1',
    sessionLabel: 'S', title: 'Bash command', detail: 'rm -rf build', createdAt: 1, expiresAt: null,
    actions: ['allow', 'deny', 'open'], ref: { approvalId: 'req-1', attentionKind: 'native' },
    ...overrides,
  };
}

/** The decider the boot builds (lib/api/owner-asks.js), with the resolver recorded instead of resolved. */
function makeDecider(overrides = {}) {
  const calls = { execute: [], cleared: [], resolved: [] };
  const decider = createOwnerAskDecider({
    selfInstanceId: () => SELF,
    ownerAuthOf: BROWSER,
    localSnapshot: () => ({ machine: SELF, asks: [approvalItem()] }),
    merged: () => ({ at: 0, machines: [], asks: [] }),
    execute: async (input) => { calls.execute.push(input); return { ok: true, state: 'resolved', decision: input.decision }; },
    approvalRow: () => null,
    attentionFrame: () => ({ seq: 3, state: null }),
    clearAttention: (sessionId, approvalId, reason) => { calls.cleared.push({ sessionId, approvalId, reason }); return { seq: 4, state: null }; },
    isTerminal: approvalResolveResultIsTerminal,
    statusFor: statusForApprovalResolveResult,
    publicResolveBody: publicApprovalResolveBody,
    ...overrides,
  });
  return { decider, calls };
}

/** A `pending_review` approval item, exactly as `lib/owner-asks.js` frames one. */
function pendingReviewItem(overrides = {}) {
  return approvalItem({
    id: 'approval:shadow:1',
    ref: { approvalId: 'shadow:1', attentionKind: 'pending_review', decisionRowId: 42 },
    ...overrides,
  });
}

test('allow on a pending_review calls resolveHuman (never execute), and a resolved outcome is 200', async () => {
  const { decider, calls } = makeDecider({
    localSnapshot: () => ({ machine: SELF, asks: [pendingReviewItem()] }),
    resolveHuman: async (args) => { calls.resolved.push(args); return { ok: true, state: 'resolved', approval_id: args.approvalId, approval_seq: 9, lane: 'pending_review', delivered: true }; },
  });
  const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:shadow:1', decision: 'allow' } });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.payload, { ok: true, state: 'resolved' });
  assert.deepEqual(calls.resolved, [{ sessionId: 'sess-1', approvalId: 'shadow:1', decision: 'allow', source: `owner-asks:${SELF}` }]);
  assert.equal(calls.execute.length, 0, 'the runtime executor is NEVER called for a pending_review');
  assert.equal(calls.cleared.length, 0, 'the resolver clears the attention itself — this branch must not clear again');
});

test('deny maps to decision=deny, and an already_resolved outcome is 409 with the durable decider', async () => {
  const { decider, calls } = makeDecider({
    localSnapshot: () => ({ machine: SELF, asks: [pendingReviewItem()] }),
    resolveHuman: async (args) => { calls.resolved.push(args); return { ok: false, state: 'already_resolved', approval_id: args.approvalId, approval_seq: 9, lane: 'pending_review' }; },
    approvalRow: () => ({ approvalId: 'shadow:1', decidedBy: 'owner-asks:hub-z', resolvedAtMs: 1700000000123 }),
  });
  const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:shadow:1', decision: 'deny' } });
  assert.equal(answer.status, 409);
  assert.deepEqual(answer.payload, { error: 'already_decided', decidedBy: 'owner-asks:hub-z', decidedAt: 1700000000123 });
  assert.equal(calls.resolved[0].decision, 'deny');
  assert.equal(calls.execute.length, 0);
});

test('a non-resolved, non-conflict resolver outcome maps through the resolve contract (unverified → 409)', async () => {
  const { decider, calls } = makeDecider({
    localSnapshot: () => ({ machine: SELF, asks: [pendingReviewItem()] }),
    resolveHuman: async () => ({ ok: false, state: 'unverified', approval_id: 'shadow:1', approval_seq: 9, lane: 'pending_review' }),
  });
  const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:shadow:1', decision: 'allow' } });
  assert.equal(answer.status, 409);
  assert.equal(answer.payload.state, 'unverified');
  assert.equal(answer.payload.error, 'approval_unverified');
  assert.equal(calls.execute.length, 0, 'still never the executor');
  assert.equal(calls.cleared.length, 0, 'a transient outcome keeps the card — and the resolver cleared nothing');
});

test('a THROWING resolver is an honest 409 unverified, never a silent success', async () => {
  const { decider, calls } = makeDecider({
    localSnapshot: () => ({ machine: SELF, asks: [pendingReviewItem()] }),
    resolveHuman: async () => { throw new Error('resolver exploded'); },
  });
  const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:shadow:1', decision: 'allow' } });
  assert.equal(answer.status, 409);
  assert.deepEqual(answer.payload, { ok: false, state: 'unverified', error: 'approval_unverified' });
  assert.equal(calls.execute.length, 0);
});

test('with NO resolveHuman wired, a pending_review falls through to the executor (the earlier behaviour)', async () => {
  const { decider, calls } = makeDecider({ localSnapshot: () => ({ machine: SELF, asks: [pendingReviewItem()] }) });
  const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:shadow:1', decision: 'allow' } });
  assert.equal(answer.status, 200);
  assert.equal(calls.execute.length, 1, 'no resolver ⇒ the executor decides, as before');
  assert.equal(calls.execute[0].approvalId, 'shadow:1');
});

test('every OTHER attention kind keeps the executor even when resolveHuman IS wired', async () => {
  const resolved = [];
  for (const attentionKind of ['hook_park', 'native', 'recovered', 'delivery_blocked']) {
    const { decider, calls } = makeDecider({
      localSnapshot: () => ({ machine: SELF, asks: [approvalItem({ ref: { approvalId: 'req-1', attentionKind } })] }),
      resolveHuman: async () => { resolved.push(attentionKind); return { ok: true, state: 'resolved' }; },
    });
    const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:req-1', decision: 'allow' } });
    assert.equal(answer.status, 200, `${attentionKind} still resolves 200`);
    assert.equal(calls.execute.length, 1, `${attentionKind} goes through the executor`);
  }
  assert.deepEqual(resolved, [], 'the resolver is called for pending_review ONLY');
});
