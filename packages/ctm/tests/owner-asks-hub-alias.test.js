'use strict';
// @test-inputs: ../lib/owner-asks-hub.js ../lib/owner-ask-decision-outbox.js ../lib/machine-identity-continuity.js

// An owner-ask card keyed to a machine's proven earlier id reads the live machine.
// Split out of tests/owner-asks-hub.test.js so that
// file stays under the 1,500-line cap; the two helpers below are the same DI wiring that file uses.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createOwnerAskHub } = require('../lib/owner-asks-hub');
const { createDecisionOutbox } = require('../lib/owner-ask-decision-outbox');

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

/** A hub wired to a fake registry list + transition fan-out, exactly as lib/api/owner-asks.js wires it. */
function makeHealthHub(initialRows = []) {
  const listeners = [];
  let rows = initialRows;
  const hub = createOwnerAskHub({
    selfInstanceId: () => 'self',
    localSnapshot: () => null,
    catalogRows: () => [],
    broadcastToBrowsers: () => {},
    now: () => 777,
    log: () => {},
    machineHealthList: () => rows,
    onHealthTransition: (fn) => {
      listeners.push(fn);
      return () => { const at = listeners.indexOf(fn); if (at >= 0) listeners.splice(at, 1); };
    },
  });
  return { hub, setRows: (next) => { rows = next; } };
}

// ---------------------------------------------------------------------------------------------
// Machine-id continuity. A card keyed to a machine's PROVEN earlier id must read
// the LIVE machine's link and health (no red line), and a decision on it must reach the live id; an id
// with NO alias keeps reading exactly as today (no false-live).
// ---------------------------------------------------------------------------------------------

const continuity = require('../lib/machine-identity-continuity');

/** A plain in-memory owner surface for the alias store ops the continuity module calls. */
function makeAliasOwner() {
  const rows = new Map(); // priorId -> {priorId, successorId, proof, provenAt}
  return {
    hubRoleStoreMutate: async (op, args = {}) => {
      if (op === 'aliasRecord') {
        const replayed = rows.has(args.priorId);
        rows.set(args.priorId, { priorId: args.priorId, successorId: args.successorId, proof: args.proof, provenAt: args.at });
        return { alias: rows.get(args.priorId), replayed };
      }
      if (op === 'aliasList') return { aliases: [...rows.values()] };
      if (op === 'successorRekey') return { changed: 0 };
      return {};
    },
  };
}

/** Run `fn` with exactly one proven alias in the continuity mirror, restoring the empty mirror after. */
async function withAlias(priorId, successorId, fn) {
  continuity._resetForTests();
  await continuity.recordAlias({ priorId, successorId, proof: 'probe', at: 1, db: makeAliasOwner() });
  try {
    return await fn();
  } finally {
    continuity._resetForTests();
  }
}

test('a card keyed to a proven earlier id reads the LIVE machine (reach + health + deliverable)', async () => {
  await withAlias('ctm-old-3456-1a2c9c', 'ctm-old-3456', async () => {
    const w = makeHealthHub([['ctm-old-3456', 'reachable']]);
    w.hub.noteFrame('ctm-old-3456', frameFor('ctm-old-3456'));
    // The live machine framed and is reachable: the earlier-id card reads exactly that, and the decide
    // gate admits it (a live link is deliverable).
    assert.equal(w.hub.reachOf('ctm-old-3456-1a2c9c'), 'live', 'the earlier id resolves to the live link');
    assert.equal(w.hub.notDeliverableNow('ctm-old-3456-1a2c9c'), false, 'a live alias is deliverable');
    assert.equal(w.hub.healthOf('ctm-old-3456-1a2c9c'), 'reachable', 'the live machine’s registry health');
    const row = w.hub.merged().machines.find((m) => m.machine === 'ctm-old-3456');
    assert.equal(row.reach, 'live');
  });
});

test('an id with NO alias reads exactly as before — no false-live', () => {
  continuity._resetForTests();
  // Never framed here, no registry verdict: link_down, and the decide path still dials it (deliverable).
  const bare = makeHealthHub([]);
  assert.equal(bare.hub.reachOf('ctm-stranger-9999'), 'link_down');
  assert.equal(bare.hub.notDeliverableNow('ctm-stranger-9999'), false);
  // Framed then dropped, with a known non-reachable health: offline, and held (the pre-change verdict).
  const stale = makeHealthHub([['ctm-stranger-9999', 'unreachable']]);
  stale.hub.noteFrame('ctm-stranger-9999', frameFor('ctm-stranger-9999'));
  stale.hub.noteLinkDown('ctm-stranger-9999');
  assert.equal(stale.hub.reachOf('ctm-stranger-9999'), 'offline');
  assert.equal(stale.hub.notDeliverableNow('ctm-stranger-9999'), true);
  continuity._resetForTests();
});

test('a decision on an earlier-id card is filed under, and delivered to, the live id', async () => {
  await withAlias('ctm-old-3456-1a2c9c', 'ctm-old-3456', async () => {
    const box = createDecisionOutbox({ now: () => 1000 });
    // The owner taps Allow on the card as the earlier id presents it.
    const queued = box.enqueue({ machine: 'ctm-old-3456-1a2c9c', id: 'approval:x', bootId: 'b', body: { decision: 'allow' } });
    assert.equal(queued.ok, true);
    // The live machine frames under its CURRENT id: the held answer drains through that id.
    const taken = box.takeDeliverable('ctm-old-3456', { bootId: 'b', askIds: new Set(['approval:x']) });
    assert.equal(taken.length, 1, 'delivered to the live id');
    assert.equal(taken[0].machine, 'ctm-old-3456', 'filed under the live id, not the dead one');
    // The entry moved rather than duplicated: the earlier id has nothing left to deliver.
    assert.equal(box.pendingFor('ctm-old-3456-1a2c9c').length, 0);
    assert.equal(box.pendingFor('ctm-old-3456').length, 0, 'taken entries are removed');
  });
});

// ---------------------------------------------------------------------------------------------
// End-to-end: the card names `box-old`, a control-link SET exists and is
// FRESH for `box-live`, and a proven alias says the two are the same machine. The card's reach must be
// the live link's (`live`), never a red "can't reach" line; with NO alias the same world reads
// `link_down`, so the fold is what turns it live — no blanket false-live. `field(m).reach` is exactly
// `reachOf(m)` (the value the hub spreads into its merged view), so that is the observable asserted.
// ---------------------------------------------------------------------------------------------
test('a box-old card reads reach:live while box-live has a fresh control link; unaliased it is link_down', async () => {
  await withAlias('box-old', 'box-live', async () => {
    const w = makeHealthHub([]);
    // box-live framed here and its link never dropped: a control-link SET exists and is fresh for it.
    w.hub.noteFrame('box-live', frameFor('box-live'));
    // The card names box-old; the alias walks it to box-live, whose set is fresh ⇒ live, not link_down.
    assert.equal(w.hub.reachOf('box-old'), 'live', "field('box-old').reach === 'live'");
    assert.equal(w.hub.notDeliverableNow('box-old'), false, 'a live alias is deliverable');
    // The merged view carries the live set under box-live with reach live.
    assert.equal(w.hub.merged().machines.find((m) => m.machine === 'box-live').reach, 'live');
  });
  // The SAME world with NO alias: box-old owns no set here (only box-live framed), so it reads link_down.
  continuity._resetForTests();
  const w = makeHealthHub([]);
  w.hub.noteFrame('box-live', frameFor('box-live'));
  assert.equal(w.hub.reachOf('box-old'), 'link_down', 'no alias ⇒ the earlier id is not silently live');
  assert.equal(w.hub.notDeliverableNow('box-old'), false, 'the decide path still dials it');
  continuity._resetForTests();
});
