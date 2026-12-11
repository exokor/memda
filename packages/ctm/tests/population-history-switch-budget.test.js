'use strict';

// The history feed's
// SWITCH BUDGET.
//
// WHY. The history fan-out moves 4 pages × 100 rows per 15 s tick (lib/population-history.js:33,36,809),
// so a switch that leaves a large row residue behind drains slowly. Raising the budget GLOBALLY is
// rejected — the feed runs per member per tick, and overrun ticks are skipped
// (lib/hosted-sync-worker.js:1066-1076). So the larger
// budget is spent on exactly ONE recipient: the target of a running (or just-finished) switch.
//
// A switch-target recipient gets 100 × 20 and a normal recipient keeps 100 × 4 — with the
// ~1 MiB encoded page budget untouched. The predicate is INJECTED, so this file needs no database.

const test = require('node:test');
const assert = require('node:assert/strict');

const flow = require('../lib/population-history');

const SELF = 'box-self';
const STANDBY = 'box-standby';
const SWITCHED = 'box-switched';
const POOL = 'pool-switch-budget';
const DIGEST = 'd'.repeat(64);

function machineRow(instanceId) {
  return { instanceId, enabled: true, url: `http://${instanceId}.test` };
}

/**
 * ONE tick of the primary half over a two-recipient fleet: the standby (an ordinary recipient) and the
 * machine a switch is copying onto. The owner returns a FULL page every time and never runs out, so the
 * only thing that can stop the loop is the BUDGET — which is the whole point of the file.
 */
function harness({ isSwitchTarget } = {}) {
  const pages = [];
  const sentBy = new Map();
  const bytes = [];
  const owner = async (op, args) => {
    if (op === 'status') {
      return { ok: true, selfInstanceId: SELF, ownThrough: 0, seedDone: true, pendingFiles: 0, poolId: POOL };
    }
    if (op === 'seed') return { ok: true, done: true, seedDone: true, phase: 'done', pendingFiles: 0 };
    if (op === 'nextFileSeed') return { ok: true, job: null, pendingFiles: 0 };
    if (op === 'fanoutPage') {
      pages.push({ limit: args.limit, afterSeq: args.afterSeq });
      const first = (Number(args.afterSeq) || 0) + 1;
      return {
        ok: true,
        more: true,
        seedDone: false,
        entries: Array.from({ length: args.limit }, (_unused, offset) => ({
          fanoutSeq: first + offset,
          sourceInstanceId: SELF,
          sourceSeq: first + offset,
          entry: { entityType: 'folder', entityId: `folder-${first + offset}`, operationId: `op-${first + offset}`, op: 'upsert' },
        })),
      };
    }
    return { ok: true };
  };
  const transport = {
    openExchange: async ({ row }) => ({ ok: true, recipientId: row.instanceId, close() {} }),
    send: async (exchange, { op, prepared, bytes: encoded }) => {
      const body = JSON.parse(prepared);
      if (op === 'cursor') return { ok: true, json: { throughSeq: 0 } };
      sentBy.set(exchange.recipientId, (sentBy.get(exchange.recipientId) || 0) + 1);
      bytes.push(encoded);
      const last = body.entries.length ? body.entries[body.entries.length - 1].fanoutSeq : 0;
      return { ok: true, json: { throughSeq: last } };
    },
  };
  const driver = flow.createPopulationHistory({
    owner,
    transport,
    configuration: {
      currentPopulationConfiguration: () => ({
        configured: true,
        poolId: POOL,
        assignment: { poolId: POOL, authorityId: 'owner-1', revision: 1, coordinatorIds: [SELF, STANDBY] },
      }),
      activePoolId: () => POOL,
    },
    runtime: {
      snapshot: () => ({
        configured: true,
        self: SELF,
        roots: [SELF, STANDBY],
        assignmentDigest: DIGEST,
        admittedPeerIds: [],
        acknowledgedTargets: [],
      }),
      isAdmittedPeer: () => true,
      bulkReplicaPeerIds: () => [STANDBY, SWITCHED],
    },
    machineRegistry: { listMachines: () => [machineRow(STANDBY), machineRow(SWITCHED)] },
    hubRole: { enabled: true, state: 'ready', historyMode: 'existing' },
    selfInstanceId: SELF,
    ...(isSwitchTarget === undefined ? {} : { isSwitchTarget }),
    now: () => 1000,
  });
  return { driver, pages, sentBy, bytes };
}

async function runTick(options) {
  const world = harness(options);
  world.driver.start();
  const result = await world.driver.tick();
  return { ...world, result };
}

/* ------------------------------------------------------------------------------------------------
 * The budget
 * ---------------------------------------------------------------------------------------------- */

test('the switch-target recipient gets 100 × 20; the ordinary one keeps 100 × 4', async () => {
  const world = await runTick({ isSwitchTarget: (recipientId) => recipientId === SWITCHED });
  assert.equal(world.result.ok, true, JSON.stringify(world.result.failures || []));

  // Both budgets now ask for the store's 100-row page (fanoutPage refuses more), so the wider budget is
  // told apart by its page COUNT per recipient, not by its limit.
  assert.equal(flow.PAGE_LIMIT_SWITCH, 100);
  assert.equal(flow.MAX_PAGES_SWITCH, 20);
  assert.equal(flow.PAGE_LIMIT, 100);
  assert.equal(flow.MAX_PAGES_PER_TICK, 4);
  assert.equal(world.pages.length, flow.MAX_PAGES_SWITCH + flow.MAX_PAGES_PER_TICK, '20 pages for the switch target + 4 for the other');
  assert.ok(world.pages.every((page) => page.limit === flow.PAGE_LIMIT), 'every page asks for the store-accepted limit');
  assert.equal(world.sentBy.get(SWITCHED), flow.MAX_PAGES_SWITCH, 'and the pages really went to it');
  assert.equal(world.sentBy.get(STANDBY), flow.MAX_PAGES_PER_TICK);

  // The per-recipient results say the same thing: 2 000 rows moved toward the switch target in ONE
  // tick, 400 toward the ordinary standby.
  const switched = world.result.replicas.find((entry) => entry.recipientId === SWITCHED);
  const standby = world.result.replicas.find((entry) => entry.recipientId === STANDBY);
  assert.equal(switched.entriesSent, 100 * 20);
  assert.equal(switched.hitCap, true, 'the tick ended on the cap, not on the journal');
  assert.equal(standby.entriesSent, 100 * 4);
  assert.equal(standby.hitCap, true);

  // The ~1 MiB encoded page budget per page is UNCHANGED (anti-goal: no global raise).
  assert.ok(world.bytes.length > 0);
  for (const encoded of world.bytes) {
    assert.ok(encoded <= flow.MAX_PAGE_BYTES, `a page must stay inside the 1 MiB budget (${encoded})`);
  }
});

test('with no switch target, BOTH recipients keep the ordinary 100 × 4', async () => {
  const world = await runTick({ isSwitchTarget: () => false });
  assert.equal(world.result.ok, true, JSON.stringify(world.result.failures || []));
  assert.deepEqual([...new Set(world.pages.map((page) => page.limit))], [flow.PAGE_LIMIT]);
  assert.equal(world.pages.length, 2 * flow.MAX_PAGES_PER_TICK, 'every recipient: 4 pages of 100');
  assert.equal(world.sentBy.get(SWITCHED), flow.MAX_PAGES_PER_TICK);
  assert.equal(world.sentBy.get(STANDBY), flow.MAX_PAGES_PER_TICK);
});

test('the predicate is re-asked per recipient and per tick, never cached across one', async () => {
  const asked = [];
  const world = await runTick({
    isSwitchTarget: (recipientId) => {
      asked.push(recipientId);
      return false;
    },
  });
  assert.deepEqual(asked, [STANDBY, SWITCHED], 'once per recipient, in fan-out order');
  assert.equal(world.result.ok, true);
});

test('a predicate that throws never widens a budget', async () => {
  const world = await runTick({ isSwitchTarget: () => { throw new Error('switch store down'); } });
  assert.equal(world.result.ok, true);
  assert.deepEqual([...new Set(world.pages.map((page) => page.limit))], [flow.PAGE_LIMIT]);
  assert.equal(world.sentBy.get(SWITCHED), flow.MAX_PAGES_PER_TICK);
});

test('an ASYNC predicate is awaited (the production default reads the switch row)', async () => {
  const world = await runTick({ isSwitchTarget: async (recipientId) => recipientId === SWITCHED });
  assert.equal(world.sentBy.get(SWITCHED), flow.MAX_PAGES_SWITCH);
  assert.equal(world.sentBy.get(STANDBY), flow.MAX_PAGES_PER_TICK);
});

test('with no predicate injected at all, an unreadable switch store is the ORDINARY budget', async () => {
  // The production default reads the durable switch row through lib/hub-role.js#switchStoreCall. In a
  // unit test nothing has configured that store, so it refuses (`role_unavailable`) — and a refusal is
  // "not a switch target", never a wider budget and never a failed tick.
  const world = await runTick({});
  assert.equal(world.result.ok, true, JSON.stringify(world.result.failures || []));
  assert.deepEqual([...new Set(world.pages.map((page) => page.limit))], [flow.PAGE_LIMIT]);
});
