'use strict';

// `home_refusal_detail` — the short, stable cause behind a bare `home_refusal` code.
//
// WHERE THIS FILE SITS. The canonical member -> local CTM -> home suite is
// `packages/agent/tests-integration/population-readthrough.test.js` (it needs a running CTM).
// This file is its SELF-CONTAINED unit-tier companion: it drives the REAL
// client surfaces (`readthrough.read` and `readthrough.partialFields`) over a DI transport, and the
// canonical suite is run unchanged alongside it.
//
// No server is listened on, no port is chosen, no brain/DB is opened and no sleep synchronizes
// anything: every assertion is on a value.

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const readthrough = require('../lib/population-readthrough');

const PRIMARY = 'primary-1';
const MEMBER = 'member-1';
const DIGEST = 'digest-a';
const TOKEN = 'ctm-test-token';

function statusBody(runtime = {}) {
  return {
    ok: true,
    runtime: { configured: true, self: MEMBER, roots: [PRIMARY], assignmentDigest: DIGEST, revision: 3, ...runtime },
  };
}

function jsonTransport(status, body) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

// A stand-in CTM: the local status read answers `readthrough` routing, every read answers `readOverride`.
function createStandInCtm({ status = statusBody(), readOverride = null } = {}) {
  const state = { calls: [] };
  async function fetchStub(target, init = {}) {
    const parsed = new URL(String(target));
    const body = init.body ? JSON.parse(init.body) : null;
    state.calls.push({ method: init.method, path: parsed.pathname, body });
    if (parsed.pathname === '/api/population/status') return jsonTransport(200, status);
    if (parsed.pathname !== '/api/population/read') throw new Error(`unexpected path ${parsed.pathname}`);
    return readOverride(body, state);
  }
  return { state, fetch: fetchStub, reads: () => state.calls.filter((call) => call.method === 'POST') };
}

function installClient(ctm) {
  return readthrough.configureForTests({ fetch: ctm.fetch, baseUrl: 'http://127.0.0.1:3456', token: TOKEN, now: () => 1_000_000 });
}

// `read`/`route` live on the client instance; `partialFields` is a module-level helper.
function clientRead(operation, payload) {
  return readthrough.getClient().read(operation, payload);
}

describe('home_refusal_detail', () => {
  afterEach(() => { readthrough._resetForTests(); });

  it('a CTM refusal exposes its cause, upstream status and HTTP status as home_refusal_detail', async () => {
    const ctm = createStandInCtm({
      readOverride: () => jsonTransport(502, { ok: false, code: 'population_read_failed', partial: true, cause: 'home_non_json', upstreamStatus: 500 }),
    });
    installClient(ctm);
    const outcome = await clientRead('memory.search', { query: 'Orion', limit: 5 });
    assert.equal(ctm.reads().length, 1, 'exactly one home attempt');
    assert.equal(outcome.handled, true);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, 'population_read_failed', 'the top-level refusal code is unchanged');

    const fields = readthrough.partialFields(outcome);
    assert.equal(fields.home_refusal, 'population_read_failed', 'home_refusal is exactly what it was');
    assert.deepEqual(fields.home_refusal_detail, { cause: 'home_non_json', upstream_status: 500, http_status: 502 });
  });

  it('a refusal with no cause still reports the detail, with cause:null', async () => {
    const ctm = createStandInCtm({
      readOverride: () => jsonTransport(502, { ok: false, code: 'population_read_failed', partial: true }),
    });
    installClient(ctm);
    const outcome = await clientRead('memory.search', { query: 'Orion', limit: 5 });
    assert.equal(outcome.code, 'population_read_failed');
    const fields = readthrough.partialFields(outcome);
    assert.equal(fields.home_refusal, 'population_read_failed');
    assert.deepEqual(fields.home_refusal_detail, { cause: null, upstream_status: null, http_status: 502 });
  });

  it('home_refusal_detail is null when nothing at all is known (a purely local refusal)', async () => {
    const ctm = createStandInCtm();
    installClient(ctm);
    const outcome = await clientRead('not-an-operation', {});
    assert.equal(outcome.handled, true);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, 'population_read_operation_not_allowed');
    const fields = readthrough.partialFields(outcome);
    assert.equal(fields.home_refusal, 'population_read_operation_not_allowed');
    assert.equal(fields.home_refusal_detail, null, 'no CTM refusal body -> no detail at all');
    assert.equal(ctm.reads().length, 0, 'a local refusal never dialled');
  });
});

// The lane-outcome LEDGER op, on the CLIENT half: it is named in the mirrored closed vocabulary (the
// same list, in the same order, as packages/ctm/lib/population-readthrough.js — pinned by
// tests-integration/population-readthrough-read-surfaces.test.js), it rides the member fan-out with
// `scope:'members'`, and an operation outside the vocabulary is refused BEFORE any dial. The four
// ROW-MERGED operations (`./population-fanout.js`'s frozen list) are deliberately untouched: a ledger
// row has no merge rule and that list is pinned exactly by
// tests-integration/mcp-usage-member-outcomes.test.js.

describe('lane_outcomes.list — the ledger op on the client half', () => {
  afterEach(() => { readthrough._resetForTests(); });

  it('is in the mirrored vocabulary at the mirrored position, and in the fan-out vocabulary', () => {
    const ops = [...readthrough.POPULATION_READ_OPERATIONS];
    assert.equal(ops.includes('lane_outcomes.list'), true);
    // Inserted BEFORE the recall/read pair, so the mirrored list's `-2` tail is unchanged.
    assert.equal(ops.indexOf('lane_outcomes.list'), ops.indexOf('agent_memory.recall') - 1);
    assert.deepEqual(ops.slice(-2), ['agent_memory.recall', 'agent_memory.read']);
    assert.deepEqual([...readthrough.LEDGER_FANOUT_OPERATIONS], ['lane_outcomes.list']);
    // NOT one of the four row-MERGED operations.
    assert.deepEqual(
      [...readthrough.FANOUT_OPERATIONS],
      ['memory.search', 'agent_memory.recall', 'context.knowledge', 'context.entities'],
    );
  });

  it('client half: the ledger op fans out with scope:"members"; an op outside the vocabulary dials NOTHING', async () => {
    const ctm = createStandInCtm({
      readOverride: () => jsonTransport(200, {
        ok: true, operation: 'lane_outcomes.list', scope: 'members',
        members: [{ instanceId: MEMBER, name: 'member', ok: true, result: { columns: ['ticket_id'], machine_id: MEMBER, rows: [{ ticket_id: 'ticket-1' }] } }],
      }),
    });
    installClient(ctm);

    const outcome = await readthrough.getClient().readMembers('lane_outcomes.list', { limit: 25 });
    assert.equal(outcome.handled, true);
    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.members.map((member) => member.instanceId), [MEMBER]);
    const posts = ctm.reads().filter((call) => call.path === '/api/population/read');
    assert.equal(posts.length, 1, 'exactly one fan-out request');
    assert.equal(posts[0].body.operation, 'lane_outcomes.list');
    assert.equal(posts[0].body.scope, 'members');
    assert.deepEqual(posts[0].body.payload, { limit: 25 });

    // An operation outside the closed vocabulary is refused before anything is dialled.
    readthrough._resetForTests();
    const cold = createStandInCtm();
    installClient(cold);
    const refused = await readthrough.getClient().readMembers('lane_outcomes.bogus', { limit: 5 });
    assert.equal(refused.handled, false);
    assert.equal(refused.reason, 'population_fanout_operation_not_allowed');
    assert.equal(cold.reads().length, 0, 'a refused operation never reached CTM');
  });
});
