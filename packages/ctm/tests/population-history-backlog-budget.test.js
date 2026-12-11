'use strict';

// The history
// feed's BACKLOG-EARNED budget.
//
// WHY. The primary's replica fan-out moves 4 pages × 100 rows per 15 s tick
// (ORDINARY_BUDGET = {limit:100, pages:4}), a slow pace for a large backlog. The larger
// SWITCH_BUDGET = {limit:100, pages:20} already exists and is production-proven, but `budgetFor` gave
// it only to a coordinator-switch target. A replica recipient whose backlog
// `sourceThrough − cursor` exceeds HISTORY_BACKLOG_WIDE_ENTRIES = 2000 gets SWITCH_BUDGET, until the
// backlog is at or below 2,000.
//
// Proven THROUGH THE REAL REPLICA LOOP with a stub owner/transport — the pages and limits the
// loop actually requests — not only by calling `budgetFor`. The owner returns a full page every time
// and never runs out, so the only thing that can stop the loop is the BUDGET.
// The ~1 MiB encoded page budget and the transport's HTTP body cap stay UNCHANGED.

const test = require('node:test');
const assert = require('node:assert/strict');

const flow = require('../lib/population-history');

const SELF = 'box-self';
const STANDBY = 'box-standby';
const POOL = 'pool-backlog-budget';
const DIGEST = 'd'.repeat(64);

function machineRow(instanceId) {
  return { instanceId, enabled: true, url: `http://${instanceId}.test` };
}

/**
 * ONE tick of the primary half over a two-recipient fleet. `sourceThrough` is the primary's own
 * journal head (what the owner's `status` reports) and `cursor` is where the recipient last ACKed
 * (what the peer's `cursor` op answers), so the loop's own backlog math is
 * `sourceThrough − cursor`.
 */
function harness({ sourceThrough, cursor = 0, isSwitchTarget } = {}) {
  const pages = [];
  const sentBy = new Map();
  const bytes = [];
  const owner = async (op, args) => {
    if (op === 'status') {
      return { ok: true, selfInstanceId: SELF, ownThrough: 0, sourceThrough, seedDone: true, pendingFiles: 0, poolId: POOL };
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
      if (op === 'cursor') return { ok: true, json: { throughSeq: cursor } };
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
      bulkReplicaPeerIds: () => [STANDBY],
    },
    machineRegistry: { listMachines: () => [machineRow(STANDBY)] },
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
 * The backlog threshold, through the real replica loop
 * ---------------------------------------------------------------------------------------------- */

test('backlog 2001 (> threshold) → the switch budget, 100 × 20, proven by the pages asked', async () => {
  // sourceThrough 2501, recipient cursor 500 → backlog 2001.
  assert.equal(flow.HISTORY_BACKLOG_WIDE_ENTRIES, 2000);
  const world = await runTick({ sourceThrough: 2501, cursor: 500, isSwitchTarget: () => false });
  assert.equal(world.result.ok, true, JSON.stringify(world.result.failures || []));
  assert.deepEqual([...new Set(world.pages.map((page) => page.limit))], [flow.PAGE_LIMIT_SWITCH]);
  assert.equal(world.pages.length, flow.MAX_PAGES_SWITCH, '20 pages of 100');
  assert.equal(world.sentBy.get(STANDBY), flow.MAX_PAGES_SWITCH);

  const standby = world.result.replicas.find((entry) => entry.recipientId === STANDBY);
  assert.equal(standby.entriesSent, 100 * 20, '2 000 entries moved in ONE tick');
  assert.equal(standby.hitCap, true, 'the tick ended on the cap, not on the journal');
});

test('backlog exactly 2000 (at the threshold) → the ordinary budget, 100 × 4', async () => {
  const world = await runTick({ sourceThrough: 2000, cursor: 0, isSwitchTarget: () => false });
  assert.equal(world.result.ok, true, JSON.stringify(world.result.failures || []));
  assert.deepEqual([...new Set(world.pages.map((page) => page.limit))], [flow.PAGE_LIMIT]);
  assert.equal(world.pages.length, flow.MAX_PAGES_PER_TICK, '4 pages of 100');
  assert.equal(world.sentBy.get(STANDBY), flow.MAX_PAGES_PER_TICK);

  const standby = world.result.replicas.find((entry) => entry.recipientId === STANDBY);
  assert.equal(standby.entriesSent, 100 * 4);
  assert.equal(standby.hitCap, true);
});

test('a coordinator-switch target keeps the switch budget at backlog 0', async () => {
  const world = await runTick({ sourceThrough: 0, cursor: 0, isSwitchTarget: (id) => id === STANDBY });
  assert.equal(world.result.ok, true, JSON.stringify(world.result.failures || []));
  assert.deepEqual([...new Set(world.pages.map((page) => page.limit))], [flow.PAGE_LIMIT_SWITCH]);
  assert.equal(world.pages.length, flow.MAX_PAGES_SWITCH);
  assert.equal(world.sentBy.get(STANDBY), flow.MAX_PAGES_SWITCH);
});

test('a missing/absent sourceThrough reads as backlog 0 — the ordinary budget, never a wider one', async () => {
  // No `sourceThrough` at all: the loop must not invent a backlog from an unknown head.
  const world = await runTick({ sourceThrough: undefined, cursor: 500, isSwitchTarget: () => false });
  assert.equal(world.result.ok, true, JSON.stringify(world.result.failures || []));
  assert.deepEqual([...new Set(world.pages.map((page) => page.limit))], [flow.PAGE_LIMIT]);
  assert.equal(world.pages.length, flow.MAX_PAGES_PER_TICK);
});

test('a recipient AHEAD of the source (negative backlog) keeps the ordinary budget', async () => {
  const world = await runTick({ sourceThrough: 100, cursor: 900, isSwitchTarget: () => false });
  assert.equal(world.result.ok, true, JSON.stringify(world.result.failures || []));
  assert.deepEqual([...new Set(world.pages.map((page) => page.limit))], [flow.PAGE_LIMIT]);
  assert.equal(world.pages.length, flow.MAX_PAGES_PER_TICK);
});

/* ------------------------------------------------------------------------------------------------
 * The byte budgets are unchanged
 * ---------------------------------------------------------------------------------------------- */

test('MAX_PAGE_BYTES (1 MiB) and the HTTP body cap are unchanged; every page stays inside them', async () => {
  assert.equal(flow.MAX_PAGE_BYTES, 1024 * 1024);
  assert.equal(typeof flow.MAX_HTTP_BODY_BYTES, 'number');
  const world = await runTick({ sourceThrough: 9999, cursor: 0, isSwitchTarget: () => false });
  assert.ok(world.bytes.length > 0);
  for (const encoded of world.bytes) {
    assert.ok(encoded <= flow.MAX_PAGE_BYTES, `a page must stay inside the 1 MiB budget (${encoded})`);
  }
});

test('every page limit the driver can ask for is one the REAL store accepts (fanoutPage refuses > MAX_PAGE)', () => {
  // The loop tests above run against a stub owner that takes any limit; the real store does not. A
  // 500-row limit was refused as history_page_too_large on every tick once a standby's backlog passed
  // 2,000, so pin the driver's limits to the store's own cap.
  const fs = require('node:fs');
  const path = require('node:path');
  const storeSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'storage', 'population-history-store.js'), 'utf8');
  const match = /^const MAX_PAGE = (\d+);/m.exec(storeSource);
  assert.ok(match, 'the store declares MAX_PAGE');
  const storeMax = Number(match[1]);
  assert.ok(flow.PAGE_LIMIT <= storeMax, `PAGE_LIMIT ${flow.PAGE_LIMIT} <= store MAX_PAGE ${storeMax}`);
  assert.ok(flow.PAGE_LIMIT_SWITCH <= storeMax, `PAGE_LIMIT_SWITCH ${flow.PAGE_LIMIT_SWITCH} <= store MAX_PAGE ${storeMax}`);
});
