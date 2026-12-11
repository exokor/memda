'use strict';
// @test-inputs: ../lib/owner-asks-hub.js ../lib/api/owner-asks.js ../lib/remote-machine-link.js ../lib/remote-machine-link-sinks.js ../lib/peer-link-frame-policy.js ../lib/owner-asks.js ../lib/hub-bridge-browser-access.js ../lib/mobile-notification-dispatcher.js ../lib/owner-ask-decision-outbox.js ../lib/machine-registry.js ../public/js/core/owner-asks-inbox.js ../lib/remote-machine-link/

// The HUB store: one owner-ask set per machine, replaced only by a newer snapshot for the same boot
// (or a new boot), kept-but-stale when a link drops, merged with this machine's own set and with the
// Items derived from a machine that never framed at all — and fanned out to browsers on change.
//
// DI only: no server, no port, no clock, no socket.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createOwnerAskHub } = require('../lib/owner-asks-hub');
const { peerLinkDropsFrame } = require('../lib/peer-link-frame-policy');
const { createMobileNotificationDispatcher } = require('../lib/mobile-notification-dispatcher');

function ask(machine, id, createdAt, kind = 'approval') {
  return { id, kind, machine, machineName: 'M', sessionId: '', sessionLabel: '', title: id, detail: '', createdAt, expiresAt: null, actions: ['open'], ref: {} };
}

function frameFor(machine, overrides = {}) {
  return {
    type: 'owner-asks',
    machine,
    machineName: `name-${machine}`,
    bootId: 'boot-1',
    seq: 1,
    at: 0,
    asks: [],
    truncated: false,
    ...overrides,
  };
}

function makeHub(overrides = {}) {
  const broadcasts = [];
  const logs = [];
  const hub = createOwnerAskHub({
    selfInstanceId: () => 'self',
    localSnapshot: () => null,
    catalogRows: () => [],
    broadcastToBrowsers: (frame) => broadcasts.push(frame),
    now: () => 777,
    log: (message) => logs.push(String(message)),
    ...overrides,
  });
  return { hub, broadcasts, logs };
}

// ---------------------------------------------------------------------------------------------
// The replace rule
// ---------------------------------------------------------------------------------------------

test('a frame with a lower-or-equal seq for the same bootId is ignored; a new bootId replaces', () => {
  const { hub } = makeHub();
  assert.equal(hub.noteFrame('box-1', frameFor('box-1', { seq: 5, asks: [ask('box-1', 'approval:a', 1)] })), true);
  assert.equal(hub.merged().asks.length, 1);

  // Equal seq, same boot: ignored (a duplicate).
  assert.equal(hub.noteFrame('box-1', frameFor('box-1', { seq: 5, asks: [] })), false);
  // Lower seq, same boot: ignored (an out-of-order path must not roll the set back).
  assert.equal(hub.noteFrame('box-1', frameFor('box-1', { seq: 4, asks: [] })), false);
  assert.equal(hub.merged().asks.length, 1, 'the set is unchanged');
  assert.equal(hub.merged().machines[0].seq, 5);

  // Greater seq, same boot: accepted.
  assert.equal(hub.noteFrame('box-1', frameFor('box-1', { seq: 6, asks: [ask('box-1', 'approval:b', 2)] })), true);
  assert.equal(hub.merged().asks[0].id, 'approval:b');

  // A NEW bootId replaces even at a lower seq (a restarted box's sequence starts over).
  assert.equal(hub.noteFrame('box-1', frameFor('box-1', { bootId: 'boot-2', seq: 0, asks: [] })), true);
  assert.deepEqual(hub.merged().asks, []);
  assert.equal(hub.merged().machines[0].bootId, 'boot-2');
});

// ---------------------------------------------------------------------------------------------
// Staleness
// ---------------------------------------------------------------------------------------------

test('noteLinkDown keeps that machine\'s items with stale:true; the next frame clears stale', () => {
  const { hub } = makeHub();
  hub.noteFrame('box-1', frameFor('box-1', { asks: [ask('box-1', 'approval:a', 1)] }));
  assert.equal(hub.merged().machines[0].stale, false);

  assert.equal(hub.noteLinkDown('box-1'), true);
  const stale = hub.merged();
  assert.equal(stale.machines[0].stale, true, 'the machine is marked unreachable');
  assert.equal(stale.asks.length, 1, 'its items are KEPT, not dropped');
  assert.equal(hub.noteLinkDown('box-1'), false, 'idempotent');
  assert.equal(hub.noteLinkDown('never-framed'), false, 'a machine with no set has nothing to mark');

  // A snapshot after reconnect clears it.
  hub.noteFrame('box-1', frameFor('box-1', { seq: 2, asks: [ask('box-1', 'approval:a', 1)] }));
  assert.equal(hub.merged().machines[0].stale, false);
});

test('a reopened link re-sending the UNCHANGED set (same boot, same seq) clears stale', () => {
  // The production reconnect: the box's set did not change while the link was down, so the producer's
  // sendTo / 30 s keepalive re-sends the SAME bootId + seq. Before the fix the hub dropped it and the
  // machine stayed "unreachable" with every Allow disabled until its set happened to change.
  const { hub } = makeHub();
  const access = ask('box-1', 'access:p1', 1);
  hub.noteFrame('box-1', frameFor('box-1', { seq: 4, asks: [access] }));
  assert.equal(hub.noteLinkDown('box-1'), true);
  assert.equal(hub.merged().machines[0].stale, true);

  assert.equal(hub.noteFrame('box-1', frameFor('box-1', { seq: 4, asks: [access] })), true,
    'the unchanged re-send is accepted as proof the link is live');
  const view = hub.merged();
  assert.equal(view.machines[0].stale, false, 'the machine is decidable again');
  assert.deepEqual(view.asks.map((a) => a.id), ['access:p1'], 'the same ask, once');

  // A second identical re-send while live changes nothing; a LOWER seq is still dropped.
  assert.equal(hub.noteFrame('box-1', frameFor('box-1', { seq: 4, asks: [access] })), false);
  assert.equal(hub.noteFrame('box-1', frameFor('box-1', { seq: 3, asks: [] })), false);
  assert.deepEqual(hub.merged().asks.map((a) => a.id), ['access:p1']);
});

test('an equal-seq re-send on a NEW connection carries that connection\'s decide token', () => {
  const { hub } = makeHub();
  hub.noteFrame('box-1', frameFor('box-1', { seq: 7, asks: [{ ...ask('box-1', 'approval:h', 1), decideToken: 'old-conn' }] }));
  hub.noteLinkDown('box-1');
  hub.noteFrame('box-1', frameFor('box-1', { seq: 7, asks: [{ ...ask('box-1', 'approval:h', 1), decideToken: 'new-conn' }] }));
  assert.equal(hub.decideTokenFor('box-1', 'approval:h'), 'new-conn', 'the dead connection\'s token is replaced');
  assert.equal(hub.merged().asks[0].decideToken, undefined, 'a served ask never carries a token');
});

// ---------------------------------------------------------------------------------------------
// The frame must name the link's own machine
// ---------------------------------------------------------------------------------------------

test('a frame whose machine differs from the link\'s instance id is ignored, and logged once', () => {
  const { hub, logs } = makeHub();
  const foreign = frameFor('box-OTHER', { asks: [ask('box-OTHER', 'approval:x', 1)] });
  assert.equal(hub.noteFrame('box-1', foreign), false);
  assert.equal(hub.noteFrame('box-1', foreign), false);
  assert.deepEqual(hub.merged().asks, [], 'nothing was written');
  assert.equal(logs.length, 1, 'logged once for this (link, frame-machine) pair');
  assert.match(logs[0], /ignoring frame/);

  // A frame with no machine at all is refused the same way.
  assert.equal(hub.noteFrame('box-1', frameFor('', {})), false);
  assert.equal(hub.noteFrame('box-1', {}), false);
  assert.equal(hub.noteFrame('box-1', null), false);
});

// ---------------------------------------------------------------------------------------------
// merged()
// ---------------------------------------------------------------------------------------------

test('merged() = local snapshot + each remote set, asks oldest-first, machines fully described', () => {
  const localAsk = ask('self', 'choice:s1', 50, 'choice');
  const { hub } = makeHub({
    localSnapshot: () => ({
      type: 'owner-asks', machine: 'self', machineName: 'This Hub', bootId: 'self-boot', seq: 9, at: 5,
      asks: [localAsk], truncated: false,
    }),
    now: () => 4242,
  });
  hub.noteFrame('box-1', frameFor('box-1', { seq: 3, asks: [ask('box-1', 'approval:a', 10)] }));
  hub.noteFrame('box-2', frameFor('box-2', { bootId: 'bb', seq: 1, asks: [ask('box-2', 'approval:b', 20)] }));

  const merged = hub.merged();
  assert.equal(merged.at, 4242);
  assert.deepEqual(merged.asks.map((entry) => entry.id), ['approval:a', 'approval:b', 'choice:s1'], 'oldest first');
  // Every machine row ALWAYS carries its own `reach` — an unwired hub (no registry reader)
  // still reports the link-only verdict, so a client can render the reach state without a health probe.
  assert.deepEqual(merged.machines, [
    { machine: 'box-1', machineName: 'name-box-1', stale: false, derived: false, bootId: 'boot-1', seq: 3, reach: 'live' },
    { machine: 'box-2', machineName: 'name-box-2', stale: false, derived: false, bootId: 'bb', seq: 1, reach: 'live' },
    { machine: 'self', machineName: 'This Hub', stale: false, derived: false, bootId: 'self-boot', seq: 9, reach: 'live' },
  ]);
});

test('a machine with no local snapshot contributes nothing (a box is not obliged to be a hub)', () => {
  const { hub } = makeHub();
  assert.deepEqual(hub.merged().machines, []);
  assert.deepEqual(hub.merged().asks, []);
});

// ---------------------------------------------------------------------------------------------
// The skew bridge
// ---------------------------------------------------------------------------------------------

test('a machine that never framed yields derived items from its catalog rows, which vanish once it frames', () => {
  const { hub } = makeHub({
    catalogRows: () => [
      {
        id: 's9',
        name: 'Old lead',
        machine: 'old-box',
        machineName: 'Old Box',
        wait: { at: 30, label: 'hook park', approval: { requestId: 'ap-old', kind: 'hook_park', command: 'rm -rf', description: 'Bash', expiresAt: 99, respond: { approve: true, deny: true } } },
        pendingGrants: [{ id: 'g-old', action: 'git_push', target: { branch: 'main' }, created_at: '2026-11-16T00:00:00.000Z' }],
        ownerQuestions: [{ id: 'oq_old', question: 'Ship it?', asked_at_ms: 12 }],
      },
      // A row with nothing pending contributes no derived items.
      { id: 's10', machine: 'old-box', machineName: 'Old Box' },
    ],
  });

  const derived = hub.merged();
  const byId = new Map(derived.asks.map((entry) => [entry.id, entry]));
  assert.equal(derived.asks.length, 3, 'one approval + one grant + one question, oldest first');
  assert.equal(byId.get('approval:ap-old').kind, 'approval');
  assert.equal(byId.get('approval:ap-old').derived, true);
  assert.deepEqual(byId.get('approval:ap-old').actions, ['allow', 'deny', 'open']);
  assert.equal(byId.get('approval:ap-old').ref.approvalId, 'ap-old');
  assert.equal(byId.get('approval:ap-old').title, 'Bash');
  assert.equal(byId.get('approval:ap-old').sessionId, 's9');
  assert.equal(byId.get('approval:ap-old').expiresAt, 99);
  assert.equal(byId.get('grant:g-old').kind, 'grant');
  assert.equal(byId.get('grant:g-old').derived, true);
  assert.equal(byId.get('question:oq_old').kind, 'question');
  assert.equal(byId.get('question:oq_old').derived, true);
  assert.deepEqual(derived.machines, [
    { machine: 'old-box', machineName: 'Old Box', stale: false, derived: true, bootId: '', seq: 0, reach: 'link_down' },
  ]);

  // A derived approval with no approve capability is open-only.
  const { hub: hub2 } = makeHub({
    catalogRows: () => [{ id: 's1', machine: 'old-box', wait: { approval: { requestId: 'ap-x', respond: { approve: false, deny: false } } } }],
  });
  assert.deepEqual(hub2.merged().asks[0].actions, ['open']);

  // Once the machine sends a frame, ITS derived items disappear (the frame is the truth).
  hub.noteFrame('old-box', frameFor('old-box', { seq: 1, asks: [ask('old-box', 'approval:real', 1)] }));
  const after = hub.merged();
  assert.deepEqual(after.asks.map((entry) => entry.id), ['approval:real']);
  assert.equal(after.machines[0].derived, false);

  // This machine's own rows are never derived from the catalog (localSnapshot is the truth for self).
  const { hub: hub3 } = makeHub({
    localSnapshot: () => ({ type: 'owner-asks', machine: 'self', machineName: 'Self', bootId: 'b', seq: 1, at: 0, asks: [], truncated: false }),
    catalogRows: () => [{ id: 's1', machine: 'self', wait: { approval: { requestId: 'ap-self' } } }],
  });
  assert.deepEqual(hub3.merged().asks, []);
});

// ---------------------------------------------------------------------------------------------
// `catalogRows()` is evaluated once per merged(), not twice
// ---------------------------------------------------------------------------------------------

test('_derivedMachines calls catalogRows exactly ONCE per merged() evaluation', () => {
  // The pre-change code read `Array.isArray(catalogRows()) ? catalogRows() : []`, so a single
  // merged() built the whole remote-rows list TWICE. A counting stub pins the call to one.
  let calls = 0;
  const rows = [
    { id: 's1', machine: 'old-box', machineName: 'Old Box', wait: { approval: { requestId: 'ap-1', respond: { approve: true, deny: false } } } },
    { id: 's2', machine: 'old-box', machineName: 'Old Box' },
  ];
  const { hub } = makeHub({ catalogRows: () => { calls += 1; return rows; } });

  calls = 0;
  const view = hub.merged();
  assert.equal(calls, 1, 'one catalogRows() build per merged(), never two');
  assert.equal(view.asks.length, 1, 'the derived item still comes through (the value is unchanged)');

  calls = 0;
  view.machines.length; // (touch: the returned view is already materialized)
  hub.merged();
  assert.equal(calls, 1, 'a second merged() is again exactly one build');
});

test('a NON-array catalogRows() return is still treated as empty (the Array.isArray guard survives)', () => {
  let calls = 0;
  const { hub } = makeHub({ catalogRows: () => { calls += 1; return null; } });
  calls = 0;
  const view = hub.merged();
  assert.equal(calls, 1, 'one call even on the non-array path');
  assert.deepEqual(view.asks, [], 'no rows, no derived asks');
});

// ---------------------------------------------------------------------------------------------
// The fan-out
// ---------------------------------------------------------------------------------------------

test('a change in the merged output broadcasts exactly one owner-asks-merged frame (browsers only)', () => {
  const { hub, broadcasts } = makeHub();
  hub.noteFrame('box-1', frameFor('box-1', { seq: 1, asks: [ask('box-1', 'approval:a', 1)] }));
  assert.equal(broadcasts.length, 1);
  assert.equal(broadcasts[0].type, 'owner-asks-merged');
  assert.deepEqual(broadcasts[0].asks.map((entry) => entry.id), ['approval:a']);
  assert.equal(typeof broadcasts[0].at, 'number');

  // The same frame again: no change, no frame.
  hub.noteFrame('box-1', frameFor('box-1', { seq: 1, asks: [ask('box-1', 'approval:a', 1)] }));
  assert.equal(broadcasts.length, 1, 'an unchanged merged view is silent');

  // A real change: exactly one more.
  hub.noteFrame('box-1', frameFor('box-1', { seq: 2, asks: [] }));
  assert.equal(broadcasts.length, 2);

  // A local change (this hub's own asks) goes through onLocalChange.
  let local = [];
  const localHub = makeHub({ localSnapshot: () => ({ type: 'owner-asks', machine: 'self', machineName: 'Self', bootId: 'b', seq: 1, at: 0, asks: local, truncated: false }) });
  localHub.hub.onLocalChange();
  assert.equal(localHub.broadcasts.length, 1);
  localHub.hub.onLocalChange();
  assert.equal(localHub.broadcasts.length, 1, 'nothing changed locally');
  local = [ask('self', 'choice:s1', 3, 'choice')];
  localHub.hub.onLocalChange();
  assert.equal(localHub.broadcasts.length, 2);

  // NOT to peer sockets: the frame is session-less and is not one of the types the peer diet lets
  // through, so the box's outbound choke point drops it for every hub-peer socket.
  assert.equal(peerLinkDropsFrame('control', 'owner-asks-merged', ''), true);
  assert.equal(peerLinkDropsFrame('viewer', 'owner-asks-merged', ''), true);
});

// ---------------------------------------------------------------------------------------------
// The link wiring: the frame is ROUTED, and a closed control link marks the machine stale.
// ---------------------------------------------------------------------------------------------

test('the hub sink receives a routed owner-asks frame and noteLinkDown on a closed control link', () => {
  const link = require('../lib/remote-machine-link');
  const sinks = require('../lib/remote-machine-link-sinks');
  const notes = [];
  const downs = [];
  link.setOwnerAskSink({
    noteFrame: (machine, frame) => notes.push({ machine, frame }),
    noteLinkDown: (machine) => downs.push(machine),
  });
  try {
    // A routed frame: no session, consumed by the sink (never reported unrouted).
    assert.equal(sinks.route({ machineInstanceId: 'box-1', kind: 'control' }, { type: 'owner-asks', machine: 'box-1' }), true);
    assert.deepEqual(notes, [{ machine: 'box-1', frame: { type: 'owner-asks', machine: 'box-1' } }]);
    // A viewer link's close must NOT mark a machine stale (its control link may still be up), and a
    // control link's close must.
    sinks.noteLinkDown({ machineInstanceId: 'box-1', kind: 'viewer' });
    sinks.noteLinkDown({ machineInstanceId: 'box-1', kind: 'control' });
    assert.deepEqual(downs, ['box-1']);
    // An unrelated type is not consumed by this module at all.
    assert.equal(sinks.route({ machineInstanceId: 'box-1', kind: 'control' }, { type: 'session-activity' }), false);
    // Clearing the sink is silent, never broken.
    link.setOwnerAskSink(null);
    assert.equal(sinks.route({ machineInstanceId: 'box-1', kind: 'control' }, { type: 'owner-asks', machine: 'box-1' }), true);
    assert.equal(notes.length, 1, 'no sink: the frame is still consumed, just not delivered');
  } finally {
    link.setOwnerAskSink(null);
    link._resetForTests();
  }
});

// ---------------------------------------------------------------------------------------------
// The READ route (GET /api/owner-asks[?scope=local])
// ---------------------------------------------------------------------------------------------

test('GET /api/owner-asks answers merged(); ?scope=local answers this machine\'s own frame', () => {
  const api = require('../lib/api/owner-asks');
  const { hub } = makeHub({
    localSnapshot: () => ({
      type: 'owner-asks', machine: 'self', machineName: 'This Hub', bootId: 'sb', seq: 2, at: 1,
      asks: [ask('self', 'choice:s1', 5, 'choice')], truncated: false,
    }),
  });
  hub.noteFrame('box-1', frameFor('box-1', { seq: 1, asks: [ask('box-1', 'approval:a', 1)] }));
  const captured = {};
  // ONE configure: a second call REPLACES the dep object, so the response seam and the lane go in
  // together (this is the same reason the boot wiring never calls configure twice).
  api.configure({
    hub,
    outbox: { snapshot: () => ({ type: 'owner-asks', machine: 'self', machineName: 'This Hub', bootId: 'sb', seq: 2, at: 1, asks: [], truncated: false }) },
    sendJsonResponse: (res, status, payload) => { captured.status = status; captured.body = payload; },
  });
  const get = (search = '') => {
    captured.status = 0; captured.body = null;
    api.handleOwnerAsks({}, {}, new URL(`http://localhost/api/owner-asks${search ? `?${search}` : ''}`));
    return captured;
  };
  try {
    const merged = get();
    assert.equal(merged.status, 200);
    assert.deepEqual(merged.body.asks.map((entry) => entry.id), ['approval:a', 'choice:s1']);
    assert.equal(merged.body.machines.length, 2, 'the box + this machine');

    const local = get('scope=local');
    assert.equal(local.status, 200);
    assert.equal(local.body.type, 'owner-asks', 'a Frame, not a merged view');
    assert.equal(local.body.machine, 'self');
    assert.deepEqual(local.body.asks, []);
    // `?scope=local` is the ONLY scope; anything else is the merged read.
    assert.equal(get('scope=other').body.machines.length, 2);
    // The route is a pure read: nothing above wrote to the store.
    assert.equal(hub.merged().asks.length, 2);
  } finally {
    api._resetForTests();
  }
});

// ---------------------------------------------------------------------------------------------
// Correction — derived items must REPUBLISH when the catalog rows change
// ---------------------------------------------------------------------------------------------

test('a catalog-row change republishes exactly one merged frame (derived items)', () => {
  let rows = [];
  const { hub, broadcasts } = makeHub({ catalogRows: () => rows });
  assert.equal(broadcasts.length, 0, 'nothing has changed yet, so nothing is broadcast');

  // An older box's NEW approval arrives on its session-list row, never on a frame.
  rows = [{
    id: 's-old',
    name: 'Old lead',
    machine: 'old-box',
    machineName: 'Old Box',
    wait: { at: 30, label: 'hook park', approval: { requestId: 'ap-new', kind: 'hook_park', description: 'Bash', respond: { approve: true, deny: true } } },
  }];
  hub.onLocalChange(); // the catalog's own change signal (server/init/03.js)
  assert.equal(broadcasts.length, 1, 'exactly one owner-asks-merged frame');
  assert.equal(broadcasts[0].type, 'owner-asks-merged');
  assert.deepEqual(broadcasts[0].asks.map((entry) => entry.id), ['approval:ap-new']);
  assert.equal(broadcasts[0].machines[0].derived, true);

  // Unchanged rows: silent (an unchanged merged view is elided).
  hub.onLocalChange();
  assert.equal(broadcasts.length, 1);

  // A second row joins: exactly one more frame, both items present.
  rows = [...rows, { id: 's-old-2', machine: 'old-box', machineName: 'Old Box', ownerQuestions: [{ id: 'oq_1', question: 'Ship?', asked_at_ms: 5 }] }];
  hub.onLocalChange();
  assert.equal(broadcasts.length, 2);
  assert.deepEqual(broadcasts[1].asks.map((entry) => entry.id), ['question:oq_1', 'approval:ap-new']);

  // Once that machine FRAMES, its derived rows are replaced by the frame, one more broadcast.
  hub.noteFrame('old-box', frameFor('old-box', { seq: 1, asks: [ask('old-box', 'approval:real', 1)] }));
  assert.equal(broadcasts.length, 3);
  assert.deepEqual(broadcasts[2].asks.map((entry) => entry.id), ['approval:real']);
  assert.equal(broadcasts[2].machines[0].derived, false);
});

test('the api module\'s noteCatalogChanged seam republishes, and is a no-op when unbuilt', () => {
  const api = require('../lib/api/owner-asks');
  const { hub, broadcasts } = makeHub({
    catalogRows: () => [{ id: 's1', machine: 'old-box', wait: { approval: { requestId: 'ap-1', respond: { approve: true } } } }],
  });
  api.noteCatalogChanged({ ownerAskHub: hub }); // the exact call server/init/03.js makes
  assert.equal(broadcasts.length, 1);
  assert.equal(broadcasts[0].type, 'owner-asks-merged');
  // CTM_OWNER_ASKS=0 (no hub) and a half-booted state are both silent, never a throw.
  api.noteCatalogChanged({});
  api.noteCatalogChanged(null);
  api.noteCatalogChanged();
  assert.equal(broadcasts.length, 1);
});

// ---------------------------------------------------------------------------------------------
// The owner-ask ROW
// a BROWSER pending ask frames — the sentence the owner reads, and the session label it names. The
// same sentence builder is what the client mirrors, so it lives in the access module, not here.
// ---------------------------------------------------------------------------------------------

test('a browser access ask carries the rendered sentence title and a non-empty sessionLabel', () => {
  const ownerAsks = require('../lib/owner-asks');
  const browserRow = {
    id: 'ask-browser',
    machineId: 'box-1',
    callerSessionId: 'c0ffee12-1111-4bbb-8ccc-000000000001',
    tier: 'browser',
    kind: 'browser',
    op: 'new_page',
    toolTier: 'act',
    origin: 'https://github.com',
    summary: 'https://github.com',
    sessionTitle: 'Cart checkout',
    leadTitle: '',
    at: 1000,
    expiresAt: 2000,
  };
  const asks = ownerAsks.accessAsks({ listPending: () => [browserRow], machine: 'hub', machineName: 'Hub' });
  assert.equal(asks.length, 1);
  assert.equal(asks[0].sessionLabel, 'Cart checkout', 'the row names the asking session');
  assert.equal(asks[0].title, 'Cart checkout wants to open github.com', 'the sentence, not `browser: …`');
  assert.equal(asks[0].detail, 'https://github.com');
  // The ref carries what the inbox Allow needs to mint the card's own grant —
  // the exact origin, the TOOL's own tier and the lead a worker's ask is answered at. A
  // row with no lead says so as null rather than dropping the key.
  assert.deepEqual(asks[0].ref, {
    pendingId: 'ask-browser',
    tier: 'browser',
    callerMachine: 'box-1',
    callerSessionId: 'c0ffee12-1111-4bbb-8ccc-000000000001',
    openSessionId: 'c0ffee12-1111-4bbb-8ccc-000000000001',
    source: '',
    lane: '',
    doorAsk: true,
    origin: 'https://github.com',
    toolTier: 'act',
    leadSessionId: null,
  });
  const workerAsk = ownerAsks.accessAsks({
    machine: 'hub', machineName: 'Hub',
    listPending: () => [{ ...browserRow, id: 'ask-browser-worker', callerSessionId: 'w0rk-2222', leadSessionId: 'c0ffee12-1111-4bbb-8ccc-000000000001', toolTier: 'observe' }],
  });
  assert.equal(workerAsk[0].ref.leadSessionId, 'c0ffee12-1111-4bbb-8ccc-000000000001');
  assert.equal(workerAsk[0].ref.toolTier, 'observe');
  assert.equal(workerAsk[0].ref.origin, 'https://github.com');

  // An unresolvable title falls back to the first 8 chars of the session id, never to an empty label.
  const untitled = ownerAsks.accessAsks({
    listPending: () => [{
      ...browserRow, id: 'ask-browser-2', sessionTitle: '', op: 'click', toolTier: 'act', origin: 'https://shop.example',
    }],
    machine: 'hub', machineName: 'Hub',
  });
  assert.equal(untitled[0].sessionLabel, 'session c0ffee12');
  assert.equal(untitled[0].title, 'session c0ffee12 wants to click and type on shop.example');

  // A NON-browser ask reads as a sentence and names its caller as the open target.
  const plain = ownerAsks.accessAsks({
    machine: 'hub', machineName: 'Hub',
    listPending: () => [{ id: 'p1', machineId: 'inst-B', callerSessionId: 'cs-1', tier: 'exec', op: 'exec', summary: 'git status', at: 99 }],
  });
  assert.equal(plain[0].sessionLabel, '');
  assert.equal(plain[0].title, 'A session wants to run commands on Hub');
  // …and its ref: the earlier fields plus the open target and the door markers, no browser key.
  assert.deepEqual(plain[0].ref, { pendingId: 'p1', tier: 'exec', callerMachine: 'inst-B', callerSessionId: 'cs-1', openSessionId: 'cs-1', source: '', lane: '', doorAsk: false });
});

// ---------------------------------------------------------------------------------------------
// The owner is TOLD.
//
// Before this, a new access ask raised no phone push at all: the in-page toast fires only when
// `document.hidden`, and the dispatcher had no access-ask builder. ONE push per ask id, from the
// hub whose merged view first holds it; a hub restart must not storm the phone with what is already
// pending.
// ---------------------------------------------------------------------------------------------

function accessAsk(machine, id, createdAt = 1, overrides = {}) {
  return {
    id,
    kind: 'access',
    machine,
    machineName: `name-${machine}`,
    sessionId: '',
    sessionLabel: '',
    title: `${id} wants exec`,
    detail: 'git status',
    createdAt,
    expiresAt: null,
    actions: ['allow', 'deny'],
    ref: { pendingId: id.replace(/^access:/, ''), tier: 'exec' },
    ...overrides,
  };
}

function localFrame(machine, asks) {
  return { type: 'owner-asks', machine, machineName: 'This Hub', bootId: 'self-boot', seq: 1, at: 0, asks, truncated: false };
}

test('the hub pushes once per NEW access item id, never for one already in the boot view', () => {
  const notified = [];
  let localAsks = [accessAsk('self', 'access:A', 5)];
  const { hub, logs } = makeHub({
    localSnapshot: () => localFrame('self', localAsks),
    notifyOwnerAskEvent: (item) => notified.push(item.id),
  });

  assert.deepEqual(notified, [], 'construction pushes nothing');
  hub.onLocalChange();
  assert.deepEqual(notified, [], 'an item present at the first merge after boot does not notify (no restart storm)');

  // A member frame ADDS a new access item X.
  hub.noteFrame('box-1', frameFor('box-1', { seq: 1, asks: [accessAsk('box-1', 'access:X', 1)] }));
  assert.deepEqual(notified, ['access:X'], 'a merged-view change adding X notifies exactly once');

  // The identical frame again: no view change at all.
  hub.noteFrame('box-1', frameFor('box-1', { seq: 1, asks: [accessAsk('box-1', 'access:X', 1)] }));
  assert.deepEqual(notified, ['access:X']);

  // A NEWER frame still holding X republishes the view and must push none.
  hub.noteFrame('box-1', frameFor('box-1', { seq: 2, asks: [accessAsk('box-1', 'access:X', 1)] }));
  assert.deepEqual(notified, ['access:X'], 'a second frame still holding X pushes none');

  // Only kind=access feeds the push; an approval arriving beside it does not.
  hub.noteFrame('box-1', frameFor('box-1', { seq: 3, asks: [accessAsk('box-1', 'access:X', 1), ask('box-1', 'approval:P', 2)] }));
  assert.deepEqual(notified, ['access:X'], 'an approval item is not an access push');

  // A new item Y beside X pushes Y alone.
  hub.noteFrame('box-1', frameFor('box-1', { seq: 4, asks: [accessAsk('box-1', 'access:X', 1), accessAsk('box-1', 'access:Y', 3)] }));
  assert.deepEqual(notified, ['access:X', 'access:Y']);

  // A LOCAL change (this hub's own new ask) pushes too — the same once-per-id rule.
  localAsks = [accessAsk('self', 'access:A', 5), accessAsk('self', 'access:Z', 6)];
  hub.onLocalChange();
  assert.deepEqual(notified, ['access:X', 'access:Y', 'access:Z']);
  hub.onLocalChange();
  assert.deepEqual(notified, ['access:X', 'access:Y', 'access:Z'], 'an unchanged local view pushes none');

  assert.deepEqual(logs, [], 'a healthy sink logs nothing');
});

test('a throwing notifyOwnerAskEvent is REPORTed, never thrown into the merge, and never retried', () => {
  const logs = [];
  const hub = createOwnerAskHub({
    selfInstanceId: () => 'self',
    localSnapshot: () => null,
    catalogRows: () => [],
    broadcastToBrowsers: () => {},
    now: () => 777,
    log: (message) => logs.push(String(message)),
    notifyOwnerAskEvent: () => { throw new Error('push-down'); },
  });

  assert.doesNotThrow(() => {
    hub.noteFrame('box-1', frameFor('box-1', { seq: 1, asks: [accessAsk('box-1', 'access:X', 1)] }));
  });
  assert.equal(hub.merged().asks.length, 1, 'the store write still happened');
  assert.equal(logs.length, 1, 'REPORTed exactly once');
  assert.match(logs[0], /notifyOwnerAskEvent failed for access:X/);

  // Still holding X: the id was marked before the call, so it is never retried.
  hub.noteFrame('box-1', frameFor('box-1', { seq: 2, asks: [accessAsk('box-1', 'access:X', 1)] }));
  assert.equal(logs.length, 1, 'never retried');
});

test('the seen-set is bounded at 1000 ids, oldest evicted', () => {
  const notified = [];
  const hub = createOwnerAskHub({
    selfInstanceId: () => 'self',
    localSnapshot: () => null,
    catalogRows: () => [],
    broadcastToBrowsers: () => {},
    now: () => 1,
    log: () => {},
    notifyOwnerAskEvent: (item) => notified.push(item.id),
  });

  const bulk = Array.from({ length: 1000 }, (_, i) => accessAsk('box-1', `access:bulk-${i}`, 1000 + i));
  hub.noteFrame('box-1', frameFor('box-1', { seq: 1, asks: bulk }));
  assert.equal(notified.length, 1000, 'every new id pushed once');

  // The 1001st id pushes too, and evicts the oldest (bulk-0) …
  hub.noteFrame('box-1', frameFor('box-1', { seq: 2, asks: [...bulk, accessAsk('box-1', 'access:bulk-1000', 9999)] }));
  assert.equal(notified.length, 1001);

  // … so re-presenting bulk-0 pushes it a second time: the cap evicted it, it did not grow.
  hub.noteFrame('box-1', frameFor('box-1', { seq: 3, asks: [accessAsk('box-1', 'access:bulk-0', 1), accessAsk('box-1', 'access:bulk-1000', 9999)] }));
  assert.equal(notified.filter((id) => id === 'access:bulk-0').length, 2, 'the oldest id was evicted');
  assert.equal(notified.filter((id) => id === 'access:bulk-999').length, 1, 'a recent id was not');
});

test('a hub whose boot view throws still notifies on the first change (degraded, never broken)', () => {
  const notified = [];
  const logs = [];
  let broken = true;
  const hub = createOwnerAskHub({
    selfInstanceId: () => 'self',
    localSnapshot: () => {
      if (broken) throw new Error('catalog down');
      return null;
    },
    catalogRows: () => [],
    broadcastToBrowsers: () => {},
    now: () => 1,
    log: (message) => logs.push(String(message)),
    notifyOwnerAskEvent: (item) => notified.push(item.id),
  });
  assert.equal(notified.length, 0);
  assert.match(logs.join('\n'), /access-ask boot seed failed/, 'the failed seed is REPORTed');

  broken = false;
  assert.doesNotThrow(() => {
    hub.noteFrame('box-1', frameFor('box-1', { seq: 1, asks: [accessAsk('box-1', 'access:X', 1)] }));
  });
  assert.deepEqual(notified, [], 'the first good merge seeds instead of pushing');
  hub.noteFrame('box-1', frameFor('box-1', { seq: 2, asks: [accessAsk('box-1', 'access:X', 1), accessAsk('box-1', 'access:Y', 2)] }));
  assert.deepEqual(notified, ['access:Y'], 'the next change pushes normally');
});

test('notifyAccessAsk pushes an approval-category payload naming caller, tier and machine', async () => {
  const sent = [];
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-asks-push-'));
  try {
    const dispatcher = createMobileNotificationDispatcher({
      db: pushFakeDb([pushDeviceRow()]),
      configDir,
      webPush: pushFakeWebPush(sent),
      now: () => Date.parse('2026-11-21T10:00:00Z'),
      logger: { warn() {} },
    });
    // The dispatcher normalizes the builder's input inside dispatch(); capture that input so the
    // stateKey itself is asserted, not only the payload it derives.
    const inputs = [];
    const realDispatch = dispatcher.dispatch.bind(dispatcher);
    dispatcher.dispatch = (input, options) => { inputs.push(input); return realDispatch(input, options); };

    const result = await dispatcher.notifyAccessAsk({
      askId: 'ask-1',
      machineName: 'box-hub',
      callerName: 'worker-7',
      tier: 'exec',
      op: 'git push',
      sessionTitle: 'Fix the relay',
    });
    assert.equal(result.sent, 1, 'one push went out');
    assert.equal(inputs[0].category, 'approval');
    assert.equal(inputs[0].source, 'access-ask');
    assert.equal(inputs[0].stateKey, 'access:ask-1');
    assert.equal(inputs[0].severity, 'high');

    const payload = sent[0].payload;
    assert.equal(payload.category, 'approval');
    assert.equal(payload.severity, 'high');
    assert.match(payload.id, /access:ask-1$/, 'the stateKey is what makes one ask one notification');
    assert.equal(payload.data.deepLink, '/m/#status', 'the phone view that renders the need-you inbox');
    assert.match(payload.body, /worker-7/, 'names the caller');
    assert.match(payload.body, /exec/, 'names the tier');
    assert.match(payload.body, /box-hub/, 'names the serving machine');
    assert.match(payload.body, /git push/, 'names the op');

    // The dispatcher's own claim is keyed on the same stateKey: a re-push of THE SAME ask is deduped.
    const second = await dispatcher.notifyAccessAsk({ askId: 'ask-1', machineName: 'box-hub', callerName: 'worker-7', tier: 'exec' });
    assert.equal(second.skipped, 'dedupe');

    // A DIFFERENT ask id is a different notification.
    const third = await dispatcher.notifyAccessAsk({ askId: 'ask-2', machineName: 'box-hub', callerName: 'worker-7', tier: 'exec' });
    assert.equal(third.sent, 1);

    // Missing inputs never produce an empty sentence (the owner must still read who wants what).
    const bare = await dispatcher.notifyAccessAsk({ askId: 'ask-3' });
    assert.equal(bare.sent, 1);
    assert.match(sent[sent.length - 1].payload.body, /A session wants access on this machine/);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// --- fakes for the real-dispatcher case (the same shape tests/connection-alerts.test.js uses) ---

function pushFakeDb(subscriptionRows = []) {
  // Stateful only where the dispatcher's contract depends on it: `INSERT OR IGNORE` into the dedupe
  // table reports 0 changes for an id already claimed (one ask = one notification).
  const claimed = new Set();
  return {
    exec() {},
    prepare(sql) {
      const statement = String(sql);
      if (statement.includes('FROM ctm_push_subs')) {
        return { all: () => subscriptionRows, get: () => subscriptionRows[0], run: () => ({ changes: 1 }) };
      }
      if (statement.includes('INSERT OR IGNORE INTO ctm_push_dedupe')) {
        return {
          run: (id) => {
            const fresh = !claimed.has(String(id));
            claimed.add(String(id));
            return { changes: fresh ? 1 : 0 };
          },
        };
      }
      return { all: () => [], get: () => undefined, run: () => ({ changes: 1 }) };
    },
  };
}

function pushDeviceRow() {
  // `settings_*` prefixed columns are what lib/mobile-push-store.js's JOIN projects into the target's
  // `settings`; include_preview is what makes payloadFor use the builder's own sentence as the body.
  return {
    id: 'sub-1',
    device_token_id: 'dev-1',
    device_label: 'Phone',
    device_scopes: '["respond"]',
    endpoint: 'https://push.example.test/sub',
    p256dh: 'p256dh-key',
    auth: 'auth-key',
    settings_enabled: 1,
    settings_include_preview: 1,
    settings_updated_at: 1234,
  };
}

function pushFakeWebPush(sent) {
  return {
    generateVAPIDKeys: () => ({ publicKey: 'public-vapid', privateKey: 'private-vapid' }),
    setVapidDetails: () => {},
    sendNotification: async (subscription, payload, options) => {
      sent.push({ subscription, payload: JSON.parse(payload), options });
    },
  };
}

test('an ask raised more than 10 min ago never pushes (a restarted hub does not re-push open asks)', () => {
  const notified = [];
  const NOW = 24 * 60 * 60 * 1000;
  let localAsks = [];
  const { hub } = makeHub({
    now: () => NOW,
    localSnapshot: () => localFrame('self', localAsks),
    notifyOwnerAskEvent: (item) => notified.push(item.id),
  });
  localAsks = [accessAsk('self', 'access:OLD', NOW - 30 * 60 * 1000), accessAsk('self', 'access:NEW', NOW - 60 * 1000)];
  hub.onLocalChange();
  assert.deepEqual(notified, ['access:NEW'], 'only the ask raised within the last 10 min pushes');
  hub.onLocalChange();
  assert.deepEqual(notified, ['access:NEW'], 'and neither pushes twice');
});

// ---------------------------------------------------------------------------------------------
// The hub push is owner-tier-generic, not access-only (the tier list)
//
// Fixtures are invented (box-a1 and made-up ids) — never a real machine name or ask id.
// ---------------------------------------------------------------------------------------------

/** An owner-tier-shaped item of any kind, with the actions the kind actually offers. */
function topAsk(machine, id, kind, createdAt, actions, extra = {}) {
  return { ...ask(machine, id, createdAt, kind), actions, ref: { pendingId: `raw-${id}` }, ...extra };
}

test('a new grant/question/choice/approval-with-actions pushes once (reason new), deduped by id', () => {
  const notified = [];
  let localAsks = [];
  const { hub } = makeHub({
    localSnapshot: () => localFrame('self', localAsks),
    notifyOwnerAskEvent: (item, reason) => notified.push(`${reason}:${item.id}`),
  });
  localAsks = [
    topAsk('self', 'grant:0a1b2c3d', 'grant', 1, ['open']),
    topAsk('self', 'question:0a1b2c3e', 'question', 2, ['open']),
    topAsk('self', 'choice:0a1b2c3f', 'choice', 3, ['open']),
    topAsk('self', 'approval:0a1b2c40', 'approval', 4, ['allow', 'deny']),
    topAsk('self', 'approval:0a1b2c41', 'approval', 5, ['open']),
    topAsk('self', 'machine_join:0a1b2c42', 'machine_join', 6, ['allow', 'deny']), // owner-tier, wakes the phone
  ];
  hub.onLocalChange();
  assert.deepEqual(notified, [
    'new:grant:0a1b2c3d', 'new:question:0a1b2c3e', 'new:choice:0a1b2c3f', 'new:approval:0a1b2c40',
    'new:machine_join:0a1b2c42',
  ], 'every owner-tier kind pushes once; an [open]-only approval is not actionable and does not');
  hub.onLocalChange();
  assert.deepEqual(notified.length, 5, 'deduped by (reason,id): an unchanged view pushes none');
});

test('a merged item that first gains unseenSince pushes once with reason unseen', () => {
  const notified = [];
  const { hub } = makeHub({
    localSnapshot: () => null,
    notifyOwnerAskEvent: (item, reason) => notified.push(`${reason}:${item.id}`),
  });
  hub.noteFrame('box-a1', frameFor('box-a1', { seq: 1, asks: [topAsk('box-a1', 'grant:0a1b2c3d', 'grant', 1, ['open'])] }));
  assert.deepEqual(notified, ['new:grant:0a1b2c3d'], 'the arrival pushes once as new');
  hub.noteFrame('box-a1', frameFor('box-a1', {
    seq: 2, asks: [topAsk('box-a1', 'grant:0a1b2c3d', 'grant', 1, ['open'], { unseenSince: 120000 })],
  }));
  assert.deepEqual(notified, ['new:grant:0a1b2c3d', 'unseen:grant:0a1b2c3d'], 'the alarm relays once, reason unseen');
  hub.noteFrame('box-a1', frameFor('box-a1', {
    seq: 3, asks: [topAsk('box-a1', 'grant:0a1b2c3d', 'grant', 1, ['open'], { unseenSince: 120000 })],
  }));
  assert.equal(notified.length, 2, 'unseen:<id> is deduped too');
});

test('access behaviour is unchanged — one new:access:<id> push, never an unseen one', () => {
  const notified = [];
  const { hub, logs } = makeHub({
    localSnapshot: () => null,
    notifyOwnerAskEvent: (item, reason) => notified.push(`${reason}:${item.id}`),
  });
  hub.noteFrame('box-a1', frameFor('box-a1', { seq: 1, asks: [accessAsk('box-a1', 'access:0a1b2c3d', 1)] }));
  assert.deepEqual(notified, ['new:access:0a1b2c3d'], 'same source, same reason, same once-per-id rule');
  assert.deepEqual(logs, [], 'a healthy sink logs nothing');
});

// ---------------------------------------------------------------------------------------------
// The `permission`
// ask reaches the phone. Its id carries NO machine, so two boxes sharing a fingerprint report the SAME
// id — every permission push key carries the machine; other kinds keep their exact `reason:id` keys.
// ---------------------------------------------------------------------------------------------

/** A `permission` item, exactly the shape lib/owner-asks-permission.js `permissionAsks` builds. */
function permAsk(machine, fingerprint, createdAt = 1, overrides = {}) {
  return {
    id: `permission:fda:${fingerprint}`, kind: 'permission', machine, machineName: `name-${machine}`,
    sessionId: '', sessionLabel: '', title: `Turn on Full Disk Access for Memda on name-${machine}`,
    detail: 'u', createdAt, expiresAt: null, dismissible: true, actions: ['open', 'check', 'dismiss'],
    ref: { rowId: 'fda', fingerprint }, ...overrides,
  };
}

/** A push spy that records what the hub really handed the sink: `{reason, machine, id}` per call. */
function pushSpy(notified) {
  return (item, reason) => notified.push({ reason, machine: item.machine, id: item.id });
}

test('a new permission ask from box A pushes new exactly once', () => {
  const notified = [];
  const { hub, logs } = makeHub({ notifyOwnerAskEvent: pushSpy(notified) });
  assert.deepEqual(notified, [], 'construction pushes nothing (the boot scan only seeds)');

  hub.noteFrame('box-a', frameFor('box-a', { seq: 1, asks: [permAsk('box-a', 'fp1')] }));
  assert.deepEqual(notified, [{ reason: 'new', machine: 'box-a', id: 'permission:fda:fp1' }],
    'a permission ask is owner-tier: one new push');

  // A newer frame still holding the same ask republishes the view and pushes none.
  hub.noteFrame('box-a', frameFor('box-a', { seq: 2, asks: [permAsk('box-a', 'fp1')] }));
  assert.equal(notified.length, 1, 'a second frame still holding the ask pushes none');
  assert.deepEqual(logs, [], 'a healthy sink logs nothing');
});

test('the SAME permission id from box B pushes new once more (per-machine dedupe)', () => {
  const notified = [];
  const { hub } = makeHub({ notifyOwnerAskEvent: pushSpy(notified) });
  hub.noteFrame('box-a', frameFor('box-a', { seq: 1, asks: [permAsk('box-a', 'same')] }));
  hub.noteFrame('box-b', frameFor('box-b', { seq: 1, asks: [permAsk('box-b', 'same')] }));
  assert.deepEqual(notified, [
    { reason: 'new', machine: 'box-a', id: 'permission:fda:same' },
    { reason: 'new', machine: 'box-b', id: 'permission:fda:same' },
  ], 'the id is IDENTICAL; only the machine differs — both boxes push');

  // Each box re-framing its own copy still pushes nothing (deduped per machine).
  hub.noteFrame('box-a', frameFor('box-a', { seq: 2, asks: [permAsk('box-a', 'same')] }));
  hub.noteFrame('box-b', frameFor('box-b', { seq: 2, asks: [permAsk('box-b', 'same')] }));
  assert.equal(notified.length, 2, 'neither box pushes its own ask twice');
});

test('the ask gaining unseenSince pushes unseen once, per machine', () => {
  const notified = [];
  const { hub } = makeHub({ notifyOwnerAskEvent: pushSpy(notified) });
  hub.noteFrame('box-a', frameFor('box-a', { seq: 1, asks: [permAsk('box-a', 'fp1')] }));
  assert.deepEqual(notified, [{ reason: 'new', machine: 'box-a', id: 'permission:fda:fp1' }]);

  hub.noteFrame('box-a', frameFor('box-a', { seq: 2, asks: [permAsk('box-a', 'fp1', 1, { unseenSince: 120000 })] }));
  assert.deepEqual(notified, [
    { reason: 'new', machine: 'box-a', id: 'permission:fda:fp1' },
    { reason: 'unseen', machine: 'box-a', id: 'permission:fda:fp1' },
  ], 'the alarm relays exactly once, reason unseen');
  hub.noteFrame('box-a', frameFor('box-a', { seq: 3, asks: [permAsk('box-a', 'fp1', 1, { unseenSince: 120000 })] }));
  assert.equal(notified.length, 2, 'unseen:<machine>/<id> is deduped too');

  // The SAME id alarming on box B is its OWN unseen push (its ledger alarm is its own).
  hub.noteFrame('box-b', frameFor('box-b', { seq: 1, asks: [permAsk('box-b', 'fp1', 1, { unseenSince: 120000 })] }));
  assert.deepEqual(notified.map((entry) => `${entry.reason}:${entry.machine}`),
    ['new:box-a', 'unseen:box-a', 'new:box-b', 'unseen:box-b'], 'box B pushes new + unseen for the same id');
});

test('a dismissed ask leaves box A\'s set and never pushes again; a new id pushes again', () => {
  // Dismissal is applied by the OWNING BOX, not the hub: lib/owner-asks.js `_collect()` hides a
  // dismissed id from its frame (`_isDismissed` at lib/owner-asks.js:1183, applied at :1235), and the
  // hub's `merged()` filters only a closed `access` ask (`_askStillOpen`), never a permission one. So a
  // dismissed permission ask simply STOPS ARRIVING in that machine's set.
  const notified = [];
  const { hub } = makeHub({ notifyOwnerAskEvent: pushSpy(notified) });
  hub.noteFrame('box-a', frameFor('box-a', { seq: 1, asks: [permAsk('box-a', 'fp1')] }));
  assert.deepEqual(notified, [{ reason: 'new', machine: 'box-a', id: 'permission:fda:fp1' }]);

  // The owner dismisses it: box A's next frame no longer carries it.
  hub.noteFrame('box-a', frameFor('box-a', { seq: 2, asks: [] }));
  assert.deepEqual(hub.merged().asks, [], 'the ask left the merged view');
  assert.equal(notified.length, 1, 'a dismissed ask never pushes again');

  // A re-probe that reads a DIFFERENT identity fingerprint is a NEW id for the same box → pushes new.
  hub.noteFrame('box-a', frameFor('box-a', { seq: 3, asks: [permAsk('box-a', 'fp2')] }));
  assert.deepEqual(notified, [
    { reason: 'new', machine: 'box-a', id: 'permission:fda:fp1' },
    { reason: 'new', machine: 'box-a', id: 'permission:fda:fp2' },
  ], 'a new id for the same box pushes new again');
});

test('a non-permission owner-tier ask keeps its exact reason:id key — no machine', () => {
  // The machine qualifier is permission-ONLY: every existing kind's key is byte-for-byte what it was.
  const notified = [];
  const { hub } = makeHub({ notifyOwnerAskEvent: pushSpy(notified) });
  hub.noteFrame('box-a', frameFor('box-a', { seq: 1, asks: [topAsk('box-a', 'grant:0a1b2c3d', 'grant', 1, ['open'])] }));
  assert.deepEqual(notified, [{ reason: 'new', machine: 'box-a', id: 'grant:0a1b2c3d' }]);
  // The same id from another machine keeps the SAME seen-key (a grant id is globally unique, so this is
  // the pre-existing behaviour and must not change).
  hub.noteFrame('box-b', frameFor('box-b', { seq: 1, asks: [topAsk('box-b', 'grant:0a1b2c3d', 'grant', 1, ['open'])] }));
  assert.equal(notified.length, 1, 'non-permission keys are unchanged: the second machine does not re-push');
});

// ---------------------------------------------------------------------------------------------
// The decision outbox's own unit contract (the module's own API, no decider, no hub)
//
// Moved here from tests/owner-asks-decide.test.js: these five tests drive
// lib/owner-ask-decision-outbox.js bare — a store swap, not a decide-route assertion — so they belong
// beside the store they read. The store test-file count is ratcheted, so this is a move, not a new file.
// ---------------------------------------------------------------------------------------------

const { createDecisionOutbox, DECISION_OUTBOX_TTL_MS, DECISION_OUTBOX_SETTLED_SHOW_MS, DECISION_OUTBOX_MAX, OUTCOMES } = require('../lib/owner-ask-decision-outbox');

const BOX = 'box-b';

function makeBareOutbox() {
  let clock = 1_000_000;
  const audited = [];
  const changes = [];
  const outbox = createDecisionOutbox({
    now: () => clock,
    log: () => {},
    audit: (row) => audited.push(row),
    onChange: (machine) => changes.push(machine),
  });
  return { outbox, audited, changes, setClock: (v) => { clock = v; }, advance: (ms) => { clock += ms; } };
}

test('the cap of 64 evicts the OLDEST entry, settled as expired_undelivered', () => {
  const { outbox, audited, advance } = makeBareOutbox();
  assert.equal(DECISION_OUTBOX_MAX, 64);
  for (let i = 0; i < DECISION_OUTBOX_MAX + 1; i += 1) {
    advance(1); // distinct queuedAt, so "oldest" is unambiguous
    assert.equal(outbox.enqueue({ machine: BOX, id: `access:${i}`, bootId: 'b', body: { machine: BOX, id: `access:${i}`, decision: 'allow' }, ownerAssert: 'a', by: 'browser:cors' }).ok, true);
  }
  assert.equal(outbox._size(), DECISION_OUTBOX_MAX, 'bounded at 64');
  const ids = outbox.pendingFor(BOX).map((entry) => entry.id);
  assert.equal(ids.includes('access:0'), false, 'the oldest is evicted');
  assert.equal(ids.includes('access:64'), true, 'the newest is kept');
  assert.deepEqual(audited.map((row) => [row.id, row.outcome, row.detail]), [['access:0', 'expired_undelivered', 'outbox_cap']]);
  assert.equal(OUTCOMES.length, 6);
});

test('the outbox: at most one entry per (machine, id) — the LAST enqueue wins', () => {
  const { outbox, advance } = makeBareOutbox();
  outbox.enqueue({ machine: BOX, id: 'access:p1', bootId: 'b', body: { machine: BOX, id: 'access:p1', decision: 'allow', ttlSec: 3600 }, ownerAssert: 'first', by: 'browser:cors' });
  advance(10);
  outbox.enqueue({ machine: BOX, id: 'access:p1', bootId: 'b', body: { machine: BOX, id: 'access:p1', decision: 'deny' }, ownerAssert: 'second', by: 'browser:cors' });
  const pending = outbox.pendingFor(BOX);
  assert.equal(pending.length, 1, 'one entry per (machine, id)');
  assert.equal(pending[0].decision, 'deny', 'the last click wins');
  assert.equal(pending[0].ttlSec, null);
  assert.equal(pending[0].always, false);
  assert.equal('ownerAssert' in pending[0], false);
});

test('the outbox: takeDeliverable returns only matching entries and settles moot/expired itself', () => {
  const { outbox, audited, advance } = makeBareOutbox();
  // One entry queued long ago — it will have outlasted the TTL by the time the trigger arrives.
  outbox.enqueue({ machine: BOX, id: 'expired', bootId: 'b1', body: { machine: BOX, id: 'expired', decision: 'allow' }, ownerAssert: 'a', by: '' });
  advance(DECISION_OUTBOX_TTL_MS + 1);
  outbox.enqueue({ machine: BOX, id: 'keep', bootId: 'b1', body: { machine: BOX, id: 'keep', decision: 'allow' }, ownerAssert: 'a', by: '' });
  outbox.enqueue({ machine: BOX, id: 'otherboot', bootId: 'b0', body: { machine: BOX, id: 'otherboot', decision: 'allow' }, ownerAssert: 'a', by: '' });
  outbox.enqueue({ machine: BOX, id: 'gone', bootId: 'b1', body: { machine: BOX, id: 'gone', decision: 'allow' }, ownerAssert: 'a', by: '' });
  const taken = outbox.takeDeliverable(BOX, { bootId: 'b1', askIds: new Set(['keep', 'otherboot', 'expired']) });
  assert.deepEqual(taken.map((entry) => entry.id), ['keep'], 'only the live, matching entries');
  const byId = new Map(audited.map((row) => [row.id, row]));
  assert.equal(byId.get('otherboot').outcome, 'moot');
  assert.equal(byId.get('otherboot').detail, 'new_boot');
  assert.equal(byId.get('gone').outcome, 'moot');
  assert.equal(byId.get('gone').detail, 'ask_left_set');
  assert.equal(byId.get('expired').outcome, 'expired_undelivered');
  assert.equal(byId.get('expired').detail, 'expired_before_delivery');
  assert.equal(byId.has('keep'), false, 'a taken entry is not settled until its outcome is known');

  // A requeue that outlasts the TTL leaves as expired, never as a retry forever.
  const [keep] = taken.filter((entry) => entry.id === 'keep');
  advance(DECISION_OUTBOX_TTL_MS + 1);
  outbox.requeue(keep);
  const expiredRow = audited.find((row) => row.id === 'keep');
  assert.equal(expiredRow.outcome, 'expired_undelivered');
  assert.equal(expiredRow.detail, 'expired_at_requeue');
  assert.equal(outbox.pendingFor(BOX).some((entry) => entry.id === 'keep'), false);
});

test('the outbox: every audit row has the documented shape, and onChange fires on enqueue/settle/cancel', () => {
  const { outbox, audited, changes } = makeBareOutbox();
  outbox.enqueue({ machine: BOX, id: 'access:p1', bootId: 'b', body: { machine: BOX, id: 'access:p1', decision: 'allow' }, ownerAssert: 'a', by: 'browser:cors' });
  assert.deepEqual(changes, [BOX], 'an enqueue is one change for that machine');
  assert.equal(outbox.cancel(BOX, 'access:p1'), true);
  assert.equal(outbox.cancel(BOX, 'access:p1'), false, 'a second cancel finds nothing');
  assert.deepEqual(changes, [BOX, BOX]);
  assert.equal(audited.length, 1);
  assert.deepEqual(Object.keys(audited[0]).sort(), ['at', 'decision', 'detail', 'id', 'kind', 'machine', 'outcome'].sort());
  assert.equal(audited[0].kind, 'decide_queued_outcome');
  assert.equal(audited[0].machine, BOX);
  assert.equal(audited[0].id, 'access:p1');
  assert.equal(audited[0].decision, 'allow');
  assert.equal(audited[0].outcome, 'cancelled');
  assert.equal(audited[0].detail, null);
});

test('the outbox: with no deps at all it is a working, silent no-op store', () => {
  const bare = createDecisionOutbox();
  assert.equal(bare.pendingFor(BOX).length, 0);
  assert.equal(bare.cancel(BOX, 'x'), false);
  assert.deepEqual(bare.takeDeliverable(BOX, { bootId: 'b', askIds: new Set() }), []);
  bare.settle(null, 'delivered');
  bare.requeue(null); // never throws
  assert.equal(bare.enqueue({ machine: '', id: '' }).ok, false, 'a body with no machine/id is refused');
});

// ---------------------------------------------------------------------------------------------
// A CLOSED access ask is not offered.
// The holder mints the ask's close instant (`expiresAt`, the idle rule in
// lib/owner-asks.js) and the hub drops it the moment that instant is behind the merge's own clock —
// from this machine's frame AND from a member's, including a set that is stale (a link that dropped
// is exactly the offline case this work is about). Nothing else about the set changes.
// ---------------------------------------------------------------------------------------------

test('an access ask past its own expiresAt is dropped from merged(); a future one is kept', () => {
  const { hub } = makeHub({
    localSnapshot: () => localFrame('self', [
      accessAsk('self', 'access:past', 5, { expiresAt: 999 }),
      accessAsk('self', 'access:future', 6, { expiresAt: 1_001 }),
    ]),
    now: () => 1_000,
  });

  assert.deepEqual(hub.merged().asks.map((a) => a.id), ['access:future'], 'the closed ask is not offered');
  // The machine row is untouched: the box is still reachable, it simply has nothing open.
  assert.deepEqual(hub.merged().machines.map((m) => m.machine), ['self']);
  assert.equal(hub.merged().machines[0].stale, false);
});

test('the drop is access-only — an approval or choice with a past expiresAt is still listed', () => {
  const { hub } = makeHub({
    localSnapshot: () => localFrame('self', [
      ask('self', 'approval:p', 1, 'approval'),                        // a pre-change row: expiresAt null
      { ...ask('self', 'choice:c', 2, 'choice'), expiresAt: 999 },     // an expired NON-access item
      accessAsk('self', 'access:dead', 3, { expiresAt: 999 }),
    ]),
    now: () => 1_000,
  });

  assert.deepEqual(hub.merged().asks.map((a) => a.id), ['approval:p', 'choice:c'],
    'only a closed ACCESS ask is filtered — a served approval keeps its own expiry semantics');
});

test('an access ask from a member frame is dropped too — and a STALE set is no exception', () => {
  const { hub } = makeHub({ now: () => 1_000 });
  hub.noteFrame('box-1', frameFor('box-1', {
    seq: 1,
    asks: [accessAsk('box-1', 'access:live', 1, { expiresAt: 1_001 }), accessAsk('box-1', 'access:gone', 2, { expiresAt: 999 })],
  }));
  assert.deepEqual(hub.merged().asks.map((a) => a.id), ['access:live'], 'the closed item is dropped from the live set');

  // The link drops: the set is KEPT but the closed ask is still not offered — offline is the
  // case the idle rule exists for, so staleness never revives a closed card.
  assert.equal(hub.noteLinkDown('box-1'), true);
  const stale = hub.merged();
  assert.equal(stale.machines[0].stale, true, 'the machine is still marked unreachable');
  assert.deepEqual(stale.asks.map((a) => a.id), ['access:live'], 'and the closed ask stays closed');
});

test('an ask with no positive expiresAt (a holder that predates the rider) is never dropped', () => {
  const { hub } = makeHub({
    localSnapshot: () => localFrame('self', [
      accessAsk('self', 'access:no-rider', 1, { expiresAt: null }),
      accessAsk('self', 'access:zero', 2, { expiresAt: 0 }),
      accessAsk('self', 'access:nan', 3, { expiresAt: 'later' }),
    ]),
    now: () => 4_000_000,
  });

  assert.deepEqual(hub.merged().asks.map((a) => a.id), ['access:no-rider', 'access:zero', 'access:nan'],
    'an unreadable expiry is unknown, not closed — an older holder is never silently hidden');
});

test('the access ask carries the HOLDER\'s own close instant, and a null/absent reader keeps the old life', () => {
  const { accessAsks } = require('../lib/owner-asks');
  const rows = [{ id: 'p1', machineId: 'box-1', callerSessionId: 'cs-1', tier: 'exec', op: 'exec', summary: 'git status', at: 10 }];
  const base = { machine: 'box-1', machineName: 'Box 1', listPending: () => rows };

  // The rider: the producer asks the HOLDER for the row's own instant (`lastActivityAt + 30 min`, capped).
  const wired = accessAsks({ ...base, expiresAtFor: () => 1_001 });
  assert.equal(wired[0].expiresAt, 1_001, 'the frame carries the holder\'s own close instant');

  // …and `merged()` is what acts on it, against the MERGE clock — from this machine's own frame too.
  const closed = makeHub({ localSnapshot: () => localFrame('box-1', wired), now: () => 1_002 });
  assert.deepEqual(closed.hub.merged().asks, [], 'the ask closed before this merge');
  const open = makeHub({ localSnapshot: () => localFrame('box-1', wired), now: () => 1_000 });
  assert.deepEqual(open.hub.merged().asks.map((a) => a.id), ['access:p1'], 'still open before it');

  // No reader, a reader that answers nothing, and a reader that throws are all the pre-change ask: no rider.
  for (const reader of [undefined, () => null, () => { throw new Error('store down'); }]) {
    const built = accessAsks(reader === undefined ? base : { ...base, expiresAtFor: reader });
    assert.equal(built[0].expiresAt, null, 'an unavailable expiry is unknown, never a fabricated instant');
  }
  // A BROWSER row's life belongs to the door store: the rider is never read for it.
  const browser = accessAsks({ ...base, listPending: () => [{ ...rows[0], kind: 'browser', tier: 'browser' }], expiresAtFor: () => 1_001 });
  assert.equal(browser[0].expiresAt, null, 'a browser ask carries no idle rider');
});

// ---------------------------------------------------------------------------------------------
// The hub seeds `healthById` once at construction (boot — `listMachines` is a sync main-DB read), keeps
// it current through `onHealthTransition`, and carries it as `machines[].health`. Reach is then ONE
// verdict: `live` while the control link is
// not stale — a live link is first-hand evidence and beats the probe — else `offline` on a KNOWN
// non-`reachable` health, else `link_down`. It rides every row as `machines[].reach` and gates a queued
// decision through `notDeliverableNow`. No timer, no probe, no hub-local verdict.
// ---------------------------------------------------------------------------------------------

const { HEALTH_STATES } = require('../lib/machine-registry');

/** A hub wired to a fake registry list + transition fan-out, exactly as lib/api/owner-asks.js wires it. */
function makeHealthHub(initialRows = []) {
  const listeners = [];
  const broadcasts = [];
  let rows = initialRows;
  const hub = createOwnerAskHub({
    selfInstanceId: () => 'self',
    localSnapshot: () => null,
    catalogRows: () => [],
    broadcastToBrowsers: (frame) => broadcasts.push(frame),
    now: () => 777,
    log: () => {},
    machineHealthList: () => rows,
    onHealthTransition: (fn) => {
      listeners.push(fn);
      return () => { const at = listeners.indexOf(fn); if (at >= 0) listeners.splice(at, 1); };
    },
  });
  return {
    hub, broadcasts, listeners,
    setRows: (next) => { rows = next; },
    emit: (event) => { for (const fn of listeners.slice()) fn(event); },
  };
}

test('a reachable→unreachable transition flips merged().machines[].health and republishes once', () => {
  const w = makeHealthHub([[BOX, 'reachable']]);
  w.hub.noteFrame(BOX, frameFor(BOX));
  const rowOf = () => w.hub.merged().machines.find((m) => m.machine === BOX);

  assert.equal(rowOf().health, 'reachable', 'the boot seed fills the very first merged()');
  const frames = w.broadcasts.length;
  w.emit({ instanceId: BOX, from: 'reachable', to: 'unreachable', cause: 'probe', at: 5 });
  assert.equal(rowOf().health, 'unreachable', 'the transition is applied to the next merge');
  assert.equal(w.broadcasts.length, frames + 1, 'the flip republishes exactly one merged frame');

  // A transition that does not move the value is not a change: no second publish.
  w.emit({ instanceId: BOX, to: 'unreachable' });
  assert.equal(w.broadcasts.length, frames + 1, 'no move, no publish');

  // The subscription is released through the unsubscribe the registry returned.
  assert.equal(typeof w.listeners[0], 'function');
});

test('a LIVE control link reads reach:live for EVERY health value, and never queues', () => {
  // A live control link is FIRST-HAND evidence and beats any direct-dial probe
  // (the K8s lease-node rule). This is what the old `health !== 'reachable'` pin got wrong — a box whose
  // frames are arriving is reachable, whatever the registry's probe last said.
  for (const health of HEALTH_STATES) {
    const w = makeHealthHub([[BOX, health]]);
    w.hub.noteFrame(BOX, frameFor(BOX));
    const row = w.hub.merged().machines.find((m) => m.machine === BOX);
    assert.equal(row.health, health, `merged() still carries the registry verdict for ${health}`);
    assert.equal(row.reach, 'live', `a live link reads live whatever the probe says (${health})`);
    assert.equal(w.hub.reachOf(BOX), 'live');
    assert.equal(w.hub.notDeliverableNow(BOX), false, `live ⇒ deliverable for ${health}`);
  }
  // A value the registry never reported ('' = no verdict at all) is still live while the link is.
  const unknown = makeHealthHub([]);
  unknown.hub.noteFrame(BOX, frameFor(BOX));
  const unknownRow = unknown.hub.merged().machines.find((m) => m.machine === BOX);
  assert.equal(unknownRow.health, '');
  assert.equal(unknownRow.reach, 'live');
  assert.equal(unknown.hub.notDeliverableNow(BOX), false, 'a live link with no verdict is never offline');
});

test('the client card flags offline with the SAME rule, for every health value', () => {
  const inbox = require('../public/js/core/owner-asks-inbox.js');
  for (const health of HEALTH_STATES) {
    const merged = {
      at: 0,
      machines: [{ machine: BOX, machineName: 'Box B', stale: false, derived: false, bootId: 'b', seq: 1, health }],
      asks: [{ id: 'approval:x', kind: 'approval', machine: BOX, machineName: 'Box B', title: 't', detail: '', createdAt: 1, actions: ['allow', 'deny', 'open'], ref: {} }],
    };
    const html = inbox.renderOwnerAskInbox(merged, {});
    assert.equal(/data-owner-ask-offline="1"/.test(html), health !== 'reachable',
      `the card flag equals health !== 'reachable' for ${health}`);
  }
});

test('a STALE link is link_down on reachable, offline on a known non-reachable health; self is always live', () => {
  // Stale + reachable → link_down: the control link dropped, but the box's own probe is still fine.
  const staleReachable = makeHealthHub([[BOX, 'reachable']]);
  staleReachable.hub.noteFrame(BOX, frameFor(BOX));
  assert.equal(staleReachable.hub.reachOf(BOX), 'live', 'reachable + live = deliverable');
  staleReachable.hub.noteLinkDown(BOX);
  assert.equal(staleReachable.hub.reachOf(BOX), 'link_down');
  assert.equal(staleReachable.hub.notDeliverableNow(BOX), true, 'a dropped control link alone is not deliverable');

  // Stale + a KNOWN non-reachable health → offline (the probe named a real state).
  for (const health of ['unreachable', 'unhealthy', 'restarting', 'unknown']) {
    const w = makeHealthHub([[BOX, health]]);
    w.hub.noteFrame(BOX, frameFor(BOX));
    w.hub.noteLinkDown(BOX);
    assert.equal(w.hub.reachOf(BOX), 'offline', `stale + ${health} reads offline`);
    assert.equal(w.hub.notDeliverableNow(BOX), true);
  }

  // A machine that NEVER framed has NO control link to read, so the registry health is the only evidence
  // Keeps `isStale` itself unchanged — an absent set is not "stale" to it, and the verdict reads
  // `hasSet` rather than calling it stale): `reachable` ⇒ live, a known non-reachable health ⇒ offline,
  // and no verdict at all ⇒ link_down.
  const neverFramedLive = makeHealthHub([[BOX, 'reachable']]);
  assert.equal(neverFramedLive.hub.isStale(BOX), false, 'isStale is unchanged — an absent set is not "stale" to it');
  assert.equal(neverFramedLive.hub.reachOf(BOX), 'live', 'absent set + a reachable probe reads live');
  const neverFramed = makeHealthHub([[BOX, 'unreachable']]);
  assert.equal(neverFramed.hub.reachOf(BOX), 'offline', 'absent set + a known non-reachable health reads offline');
  const noVerdict = makeHealthHub([]);
  assert.equal(noVerdict.hub.reachOf(BOX), 'link_down', 'absent set + no verdict reads link_down');
  // ...but it is still DIALLED: nothing says it is down, and a held answer could never drain (delivery
  // fires on a frame from a set that exists). A transport 503 still queues via the decide route.
  assert.equal(noVerdict.hub.notDeliverableNow(BOX), false, 'absent set + no verdict is dialled, not held');
  assert.equal(neverFramed.hub.notDeliverableNow(BOX), true, 'absent set + a known non-reachable health is held');

  // This machine is always live to itself, whatever it knows about its own link or its own health.
  const self = makeHealthHub([['self', 'unreachable'], [BOX, 'unreachable']]);
  self.hub.noteFrame(BOX, frameFor(BOX));
  self.hub.noteLinkDown(BOX);
  assert.equal(self.hub.reachOf('self'), 'live', 'this machine is never offline to itself');
  assert.equal(self.hub.notDeliverableNow('self'), false, 'this machine is never not-deliverable to itself');
  assert.equal(self.hub.notDeliverableNow(BOX), true, 'a stale, registry-unreachable box is not deliverable now');
});

test('the GET path does no registry read — the seed runs once at construction, never per merge', () => {
  let reads = 0;
  const hub = createOwnerAskHub({
    selfInstanceId: () => 'self',
    localSnapshot: () => null,
    catalogRows: () => [],
    broadcastToBrowsers: () => {},
    now: () => 777,
    log: () => {},
    machineHealthList: () => { reads += 1; return [[BOX, 'reachable']]; },
  });
  hub.noteFrame(BOX, frameFor(BOX));
  hub.merged();
  hub.merged();
  hub.merged();
  assert.equal(reads, 1, 'listMachines is called exactly once, at boot — a GET never touches the main DB');
});

test('merged().machines[].queuedSettled carries this machine\'s FINAL lines, and health rides the same row', () => {
  const settled = [{ id: 'access:p1', decision: 'allow', outcome: 'delivered', detail: null, at: 12 }];
  const hub = createOwnerAskHub({
    selfInstanceId: () => 'self',
    localSnapshot: () => null,
    catalogRows: () => [],
    broadcastToBrowsers: () => {},
    now: () => 777,
    log: () => {},
    machineHealthList: () => [[BOX, 'unreachable']],
    queuedSettledFor: (machine) => (machine === BOX ? settled : []),
  });
  hub.noteFrame(BOX, frameFor(BOX));
  const row = hub.merged().machines.find((m) => m.machine === BOX);
  assert.deepEqual(row.queuedSettled, settled, 'the settled line is served on the machine row');
  assert.equal(row.health, 'unreachable', 'and the health verdict rides the same row');
  // The reach verdict rides the same row too. The link is LIVE here (it just framed), so
  // it reads `live` even though the probe says `unreachable` — the live link is first-hand evidence.
  assert.equal(row.reach, 'live', 'the reach verdict is on the machine row');
  hub.noteLinkDown(BOX);
  assert.equal(hub.merged().machines.find((m) => m.machine === BOX).reach, 'offline',
    'once the link drops, the known non-reachable health reads offline');
  // A hub wired WITHOUT the registry reader carries no `health` (the pre-change shape) — but STILL carries
  // `reach` (unconditional: the client fallback reads it even from an unwired hub).
  const bare = makeHub();
  bare.hub.noteFrame(BOX, frameFor(BOX));
  const bareRow = bare.hub.merged().machines.find((m) => m.machine === BOX);
  assert.equal('queuedSettled' in bareRow, false);
  assert.equal('health' in bareRow, false);
  assert.equal(bareRow.reach, 'live', 'reach is unconditional; only `health` needs the reader');
});

// ---------------------------------------------------------------------------------------------
// The decision outbox is DURABLE: an enqueue writes `<dataDir>/owner-ask-decision-outbox.json`
// (atomic, mode 0600), a FRESH instance over the same dir hydrates the queue back, and an entry past
// its 24 h `expiresAt` settles `expired_undelivered` — the FINAL line `settledFor` serves for 30 min.
// ---------------------------------------------------------------------------------------------

test('the decision outbox persists to <dataDir>/owner-ask-decision-outbox.json at mode 0600 and rehydrates on restart', async () => {
  // The fs seam is INJECTED (the outbox writes through `writeFileAtomic`/`readFile`, exactly the pair the
  // boot factory hands it), so this test stays a hermetic unit: a Map stands in for the disk and we assert
  // the path, the mode and the bytes the code itself would have written.
  const writes = [];
  const disk = new Map();
  const writeFileAtomic = async (file, data, opts) => {
    writes.push({ file, data, mode: opts && opts.mode });
    disk.set(file, data);
  };
  const readFile = async (file) => {
    if (!disk.has(file)) {
      const missing = new Error(`ENOENT: ${file}`);
      missing.code = 'ENOENT';
      throw missing;
    }
    return disk.get(file);
  };
  const dir = '/data/ctm';

  const first = createDecisionOutbox({ now: () => 1_000_000, dataDir: dir, writeFileAtomic, readFile, fileMode: 0o600 });
  await first.ready();
  const answer = first.enqueue({
    machine: BOX, id: 'access:p1', bootId: 'b1', body: { decision: 'allow' }, ownerAssert: 'hub:lead', by: 'hub',
  });
  assert.equal(answer.ok, true);
  assert.equal(answer.expiresAt, 1_000_000 + DECISION_OUTBOX_TTL_MS, 'the deadline is the 24 h TTL from the click');
  await first.flush();

  assert.equal(writes.length, 1, 'the enqueue wrote the outbox file exactly once');
  assert.equal(writes[0].file, `${dir}/owner-ask-decision-outbox.json`, 'the path is <dataDir>/owner-ask-decision-outbox.json');
  assert.equal(writes[0].mode, 0o600, 'the file is owner-only (mode 0600)');
  const payload = JSON.parse(writes[0].data);
  assert.equal(payload.v, 1, 'the file shape is {v:1, entries, settled}');
  assert.equal(payload.entries.length, 1);
  assert.equal(payload.entries[0].ownerAssert, 'hub:lead', 'the owner-assert captured at click time rides the file');

  const second = createDecisionOutbox({ now: () => 1_000_001, dataDir: dir, writeFileAtomic, readFile, fileMode: 0o600 });
  await second.ready();
  assert.equal(second.pendingFor(BOX).length, 1, 'a fresh boot over the same dataDir still holds the queued answer');
  assert.equal(second.pendingFor(BOX)[0].id, 'access:p1');
  // The rehydrated entry kept its click-time assert: a later write from THIS instance still carries it.
  second.enqueue({ machine: BOX, id: 'access:p2', bootId: 'b1', body: { decision: 'deny' }, ownerAssert: 'hub:lead:2' });
  await second.flush();
  const reread = JSON.parse(writes[writes.length - 1].data);
  const survived = reread.entries.find((entry) => entry.id === 'access:p1');
  assert.equal(survived && survived.ownerAssert, 'hub:lead', 'the click-time assert survived the round trip');

  // A third boot over an EMPTY dir (ENOENT) is a clean, empty queue — never a crash.
  const third = createDecisionOutbox({
    now: () => 1_000_002, dataDir: '/data/other', writeFileAtomic, readFile, fileMode: 0o600,
  });
  await third.ready();
  assert.deepEqual(third.pendingFor(BOX), [], 'a missing outbox file hydrates as an empty queue');
});

test('an entry past its 24 h deadline settles expired_undelivered, which settledFor serves for 30 minutes', () => {
  let at = 5_000_000;
  const outbox = createDecisionOutbox({ now: () => at });
  outbox.enqueue({ machine: BOX, id: 'access:p1', bootId: 'b1', body: { decision: 'allow' } });
  // 24 h + 1 ms later the take settles it expired and hands nothing out.
  at += DECISION_OUTBOX_TTL_MS + 1;
  assert.deepEqual(outbox.takeDeliverable(BOX, { bootId: 'b1', askIds: new Set(['access:p1']) }), [],
    'an expired entry is never delivered');
  const settled = outbox.settledFor(BOX);
  assert.equal(settled.length, 1);
  assert.equal(settled[0].outcome, 'expired_undelivered');
  // ...and the FINAL line is gone once its own show window passes.
  at += DECISION_OUTBOX_SETTLED_SHOW_MS + 1;
  assert.deepEqual(outbox.settledFor(BOX), [], 'the final line is shown for 30 minutes, then dropped');
});

test('a failed delivery records lastAttempt:{at, code} on the entry — served on pendingFor rows and rehydrated', async () => {
  // A held answer is never silent. The forward
  // failure is recorded on the entry as `lastAttempt:{at, code}`, so the queued row can read
  // "last try HH:MM: <plain reason>". Nothing else about the entry — or the un-attempted case — changes.
  const disk = new Map();
  const writeFileAtomic = async (file, data) => { disk.set(file, data); };
  const readFile = async (file) => {
    if (!disk.has(file)) { const missing = new Error(`ENOENT: ${file}`); missing.code = 'ENOENT'; throw missing; }
    return disk.get(file);
  };
  const dir = '/data/ctm-outbox5';
  let at = 2_000_000;
  const box = createDecisionOutbox({ now: () => at, dataDir: dir, writeFileAtomic, readFile, fileMode: 0o600 });
  await box.ready();
  box.enqueue({ machine: BOX, id: 'access:p1', bootId: 'b1', body: { decision: 'allow' } });
  // A never-attempted entry carries no `lastAttempt` key at all (byte-for-byte the pre-change row shape).
  assert.equal('lastAttempt' in box.pendingFor(BOX)[0], false, 'no attempt yet ⇒ no lastAttempt key');

  // Take it (a drain) and fail the forward with a transport code.
  const [entry] = box.takeDeliverable(BOX, { bootId: 'b1', askIds: new Set(['access:p1']) });
  at += 5000;
  box.requeue(entry, 'machine_unreachable');
  assert.deepEqual(box.pendingFor(BOX)[0].lastAttempt, { at: 2_005_000, code: 'machine_unreachable' },
    'the failed attempt is recorded and served on the pending row');

  // A THROWING forward with no code names the generic one.
  const [entry2] = box.takeDeliverable(BOX, { bootId: 'b1', askIds: new Set(['access:p1']) });
  at += 1;
  box.requeue(entry2);
  assert.deepEqual(box.pendingFor(BOX)[0].lastAttempt, { at: 2_005_001, code: 'delivery_failed' },
    'a throw with no code is delivery_failed');
  await box.flush();

  // A fresh boot over the same dir rehydrates the last attempt — a restart loses none of the owner's context.
  const second = createDecisionOutbox({ now: () => at, dataDir: dir, writeFileAtomic, readFile, fileMode: 0o600 });
  await second.ready();
  assert.deepEqual(second.pendingFor(BOX)[0].lastAttempt, { at: 2_005_001, code: 'delivery_failed' },
    'lastAttempt survives the restart');
});

test('the desktop draws each settled host line ONCE across renders, and the phone suppresses it inline', () => {
  const inbox = require('../public/js/core/owner-asks-inbox.js');
  inbox._resetOwnerAskSettledSeen();
  const settled = { machine: BOX, id: 'access:p1', decision: 'allow', outcome: 'delivered', detail: null, at: 42 };
  const merged = {
    at: 0,
    machines: [{ machine: BOX, machineName: 'Box B', stale: false, derived: false, bootId: 'b', seq: 1, health: 'reachable', queuedSettled: [settled] }],
    asks: [{ id: 'approval:x', kind: 'approval', machine: BOX, machineName: 'Box B', title: 't', detail: '', createdAt: 1, actions: ['open'], ref: {} }],
  };
  const first = inbox.renderOwnerAskInbox(merged, {});
  assert.match(first, /data-owner-ask-settled="1"/, 'the desktop draws the settled line inline (the machine-section line)');
  assert.match(first, /Applied — your Allow for Box B was applied\./, 'it is the rendered sentence, not a raw outcome code');
  const second = inbox.renderOwnerAskInbox(merged, {});
  assert.doesNotMatch(second, /data-owner-ask-settled="1"/, 'a refresh does not repeat a line the owner has already read');
  // The phone surfaces settled lines at the HOST instead, so `settledAtHost` draws none inline.
  inbox._resetOwnerAskSettledSeen();
  const phone = inbox.renderOwnerAskInbox(merged, { settledAtHost: true });
  assert.doesNotMatch(phone, /data-owner-ask-settled="1"/, 'the phone never double-draws a settled line');
});
