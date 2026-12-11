'use strict';

// The member-read FAN-OUT's leg list.
//
// The defect this file pins: `handleMemberFanout` (lib/population-member-read.js) built its legs from
// every ENABLED row in this box's registry, so it dialled rows the inbound path would refuse —
// REACH-ONLY rows (lib/machine-registry-reach.js `appendLinkOnlyMachines`: a peer that reached us
// over a reverse link, or a leaked test-fixture link) and rows belonging to another pool. The hub's
// audit then records `relay.population.member_read` refusals `machine_unknown` against a foreign
// pool member — one leg burned per fan-out, per box.
//
// The fix filters the OUTBOUND list with the INBOUND admission predicate
// (`knownEnabledPoolSource`: id shape + `pool.isMember` + an enabled registry row), injected into the
// member-read ctx as `ctx.isFanoutMember`.
//
// The pre-fix failure witness: with the predicate filter removed, the FIRST test below sees three
// dialled legs (`ctm-member-a-3456`, `g1`, `ctm-stranger-b-3456`) instead of one.
//
// Tier: UNIT. Everything is injected — a registry double, a pool double, a loopback proof and a
// `callMember` transport — so no link is dialled, no port is bound, no data dir is touched and the
// clock is never read for a decision.

// @test-inputs: ../lib/population-member-read.js ../lib/population-readthrough.js ../lib/ledger-projection.js

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createPopulationReadthrough, POPULATION_READ_OPERATIONS, WIRE_VERSION } = require('../lib/population-readthrough');
// The member-read module directly, so its DEFAULT (no `ctx.isDialable`) is pinned too.
const { createMemberRead } = require('../lib/population-member-read');

const SELF = 'ctm-self-3456';
const MEMBER_A = 'ctm-member-a-3456';
// The fixture link's grantor id, verbatim (tests/reach-link-name-refresh.test.js `g1` / 'Local CTM'):
// it is a reach-only row — a grantor that is not itself a pool member.
const REACH_ONLY = 'g1';
// An ENABLED row this box's pool does not hold (another pool's member, or a stale registration).
const NON_MEMBER_B = 'ctm-stranger-b-3456';

/** This box's registry: itself, one real pool member, the reach-only fixture row, and a stranger. */
function registryRows(extra = []) {
  return {
    machines: [
      { instanceId: SELF, displayName: 'this box', enabled: 1, urls: ['http://127.0.0.1:3456'] },
      { instanceId: MEMBER_A, displayName: 'member A', enabled: 1, urls: ['http://127.0.0.1:1'] },
      { instanceId: REACH_ONLY, displayName: 'Local CTM', enabled: 1, transport: 'reach', urls: [] },
      { instanceId: NON_MEMBER_B, displayName: 'stranger B', enabled: 1, urls: ['http://127.0.0.1:2'] },
      ...extra,
    ],
  };
}

/** A pool double: only MEMBER_A and this box are members (so `g1` and B are refused inbound too). */
function poolDouble(memberIds = [MEMBER_A, SELF]) {
  return { poolId: () => 'pool-1', isMember: (id) => memberIds.includes(String(id)) };
}

/** A leg transport that records every dial and answers as a willing member. */
function recordingCallMember() {
  const dialed = [];
  const impl = (operation, envelope, memberId, deadlineMs) => {
    dialed.push({ operation, envelope, memberId, deadlineMs });
    return Promise.resolve({
      ok: true,
      result: {
        ok: true,
        result: { rows: [{ id: `${memberId}-row` }] },
        instanceId: memberId,
        home_position: { origin: memberId, seq: 1 },
      },
    });
  };
  impl.dialed = dialed;
  return impl;
}

/** One instance over the doubles, with a RECORDING leg transport. */
function instance({ rows = registryRows(), pool = poolDouble(), callMember = recordingCallMember() } = {}) {
  const rt = createPopulationReadthrough({
    machineRegistry: () => rows,
    pool,
    identity: SELF,
    isLoopbackRequest: () => true,
    callMember,
  });
  return { rt, dialed: callMember.dialed };
}

/** The local caller a `scope:'members'` fan-out requires (a peer is refused by name). */
function localReq() {
  return { ctmAuth: { authenticated: true, source: '' }, headers: {} };
}

function fanoutBody(extra = {}) {
  return { v: WIRE_VERSION, operation: 'memory.search', payload: { query: 'gpu box' }, scope: 'members', ...extra };
}

test('registry rows {member A, reach-only g1, enabled non-member B} ⇒ exactly ONE leg (A)', async () => {
  const { rt, dialed } = instance();
  const res = await rt.handleMemberFanout(localReq(), fanoutBody());

  assert.equal(res.status, 200, 'the fan-out itself succeeds');
  assert.equal(res.body.ok, true);
  assert.equal(res.body.scope, 'members');
  assert.deepEqual(dialed.map((leg) => leg.memberId), [MEMBER_A], 'one leg, to the one real pool member');
  assert.deepEqual(res.body.members.map((member) => member.instanceId), [MEMBER_A]);
  assert.equal(res.body.members[0].ok, true);
  assert.deepEqual(res.body.members[0].result, { rows: [{ id: `${MEMBER_A}-row` }] });

  // The two exclusions the fix names, asserted directly so a regression cannot pass by accident.
  assert.equal(dialed.some((leg) => leg.memberId === REACH_ONLY), false, 'a reach-only row is never dialled');
  assert.equal(dialed.some((leg) => leg.memberId === NON_MEMBER_B), false, 'a non-member row is never dialled');
  assert.equal(dialed.some((leg) => leg.memberId === SELF), false, 'this machine is never asked for its own brain');
});

test('a registry holding ONLY the reach-only row dials nobody', async () => {
  const rows = { machines: [{ instanceId: REACH_ONLY, displayName: 'Local CTM', enabled: 1, transport: 'reach' }] };
  const { rt, dialed } = instance({ rows });
  const res = await rt.handleMemberFanout(localReq(), fanoutBody());

  assert.equal(res.body.ok, true);
  assert.deepEqual(dialed, [], 'no leg is dialled, so no machine_unknown refusal can be recorded');
  assert.deepEqual(res.body.members, []);
});

test('the predicate is read PER CALL — a later configure() wins, and a disabled pool row drops out', async () => {
  const { rt, dialed } = instance();
  await rt.handleMemberFanout(localReq(), fanoutBody());
  assert.deepEqual(dialed.map((leg) => leg.memberId), [MEMBER_A]);

  // A row that is a pool member but DISABLED is refused by the same predicate (its own `enabled` check).
  rt.configure({ machineRegistry: () => ({ machines: [...registryRows().machines, { instanceId: 'ctm-member-off-3456', displayName: 'off', enabled: 0 }] }), pool: poolDouble([MEMBER_A, SELF, 'ctm-member-off-3456']) });
  dialed.length = 0;
  await rt.handleMemberFanout(localReq(), fanoutBody());
  assert.deepEqual(dialed.map((leg) => leg.memberId), [MEMBER_A], 'a disabled pool row is not a leg');

  // The pool loses A: the very same registry now dials nobody — the predicate is the live function.
  rt.configure({ pool: poolDouble([SELF]) });
  dialed.length = 0;
  const res = await rt.handleMemberFanout(localReq(), fanoutBody());
  assert.deepEqual(dialed, [], 'a row this box no longer holds in its pool is never dialled');
  assert.deepEqual(res.body.members, []);
});

test('the per-leg cap and the operation still travel unchanged (the fix narrows the list only)', async () => {
  const { rt, dialed } = instance();
  await rt.handleMemberFanout(localReq(), fanoutBody({ payload: { query: 'x', limit: 500 }, deadlineMs: 1000 }));

  assert.equal(dialed.length, 1);
  assert.equal(dialed[0].operation, 'population.member_read', 'the leg rides the member-read op');
  assert.equal(dialed[0].envelope.operation, 'memory.search', 'and carries the caller\u2019s read operation');
  assert.equal(dialed[0].envelope.payload.limit, 50, 'MEMBER_LEG_LIMIT_MAX still caps one leg');
  assert.equal(dialed[0].envelope.payload.query, 'x');
  assert.equal(dialed[0].deadlineMs, 1000);
});

// A REFUSED member leg names its cause, not only a code — `memberLegVerdict` copies the member verdict's own `error.message` onto
// the leg as a bounded `message` (≤ 160 chars), alongside the unchanged `code`. The real leg transport
// (`hub-bridge-population-ops.js` `callLinkedHub`) answers a transport/app refusal in exactly this
// `{ok:false, error:{code, message}}` shape, so the leg can say "hub_unreachable: no hub control link"
// instead of a bare code.
test('a refused member leg carries its named code AND the member verdict\'s bounded message', async () => {
  const callMember = () => Promise.resolve({ ok: false, error: { code: 'population_read_failed', message: 'x'.repeat(400) } });
  const { rt } = instance({ callMember });
  const res = await rt.handleMemberFanout(localReq(), fanoutBody());

  assert.equal(res.status, 200, 'a refused leg never fails the whole fan-out');
  assert.equal(res.body.members.length, 1);
  const leg = res.body.members[0];
  assert.equal(leg.instanceId, MEMBER_A);
  assert.equal(leg.ok, false);
  assert.equal(leg.code, 'population_read_failed', 'the named code is unchanged');
  assert.equal(leg.message, 'x'.repeat(160), 'the message is the member verdict\'s own text, truncated to 160');
  assert.equal(leg.message.length, 160);
});

test('a refusal with no message carries an empty one; a non-object verdict keeps the fallback code', async () => {
  // A verdict-level refusal with a code but no message → code kept, message ''.
  const noMessage = instance({ callMember: () => Promise.resolve({ ok: false, error: { code: 'target_unavailable' } }) });
  const noMessageRes = await noMessage.rt.handleMemberFanout(localReq(), fanoutBody());
  assert.equal(noMessageRes.body.members[0].code, 'target_unavailable');
  assert.equal(noMessageRes.body.members[0].message, '', 'no reason text ⇒ an empty (never missing) message');

  // A verdict that is not a plain object → the fallback code, with no message key at all.
  const garbage = instance({ callMember: () => Promise.resolve('not-an-object') });
  const garbageRes = await garbage.rt.handleMemberFanout(localReq(), fanoutBody());
  assert.equal(garbageRes.body.members[0].code, 'population_read_failed');
  assert.equal('message' in garbageRes.body.members[0], false, 'an unreadable verdict has no message field');

  // A non-string message is no message — the bound never coerces a value into the leg.
  const nonString = instance({ callMember: () => Promise.resolve({ ok: false, error: { code: 'target_unavailable', message: 42 } }) });
  const nonStringRes = await nonString.rt.handleMemberFanout(localReq(), fanoutBody());
  assert.equal(nonStringRes.body.members[0].code, 'target_unavailable');
  assert.equal(nonStringRes.body.members[0].message, '', 'a non-string message is dropped, not coerced');
});

// \u2500\u2500 The FAN-OUT SKIPS a member the registry already records as not reachable \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500
//
// The defect: `handleMemberFanout` dialled EVERY enabled pool row (`Promise.all`), so a row the
// registry records `health: 'unreachable'` (never seen: `lastSeenAt: 0`) still held its leg until the
// 8 s deadline on both the member and the coordinator. The home read already refuses such
// a row (`rowProbedDialable`, lib/population-readthrough.js:453). The fan-out now splits the leg list with the
// SAME predicate and answers a non-dialable row WITHOUT a dial: `{ok:false, code:'member_unreachable',
// ms:0}`, in place. The predicate is injected as `ctx.isDialable`; an UNWIRED one is "dialable"
// (today's behaviour), so an older wiring or a bare test ctx is unchanged.

/** A registry row builder: id + display name + optional health, enabled. */
function memberRow(instanceId, health) {
  return { instanceId, displayName: instanceId, enabled: 1, ...(health === undefined ? {} : { health }) };
}

test('an unreachable row is answered in place, never dialled (reachable/empty rows dial as today)', async () => {
  const rows = { machines: [memberRow(SELF), memberRow('m-a', 'unreachable'), memberRow('m-b', 'reachable'), memberRow('m-c')] };
  const pool = poolDouble([SELF, 'm-a', 'm-b', 'm-c']);
  const callMember = recordingCallMember();
  const rt = createPopulationReadthrough({ machineRegistry: () => rows, pool, identity: SELF, isLoopbackRequest: () => true, callMember });

  const res = await rt.handleMemberFanout(localReq(), fanoutBody());

  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.deepEqual(callMember.dialed.map((leg) => leg.memberId), ['m-b', 'm-c'], 'only the dialable rows are dialled');
  // The legs keep REGISTRY ORDER, and the skipped row is named at its own position (never dropped).
  assert.deepEqual(res.body.members.map((m) => m.instanceId), ['m-a', 'm-b', 'm-c']);
  assert.deepEqual(res.body.members[0], { instanceId: 'm-a', name: 'm-a', ok: false, code: 'member_unreachable', ms: 0 });
  assert.equal(res.body.members[1].ok, true);
  assert.equal(res.body.members[2].ok, true);
  // The skipped row was never dialled by any spelling of its id.
  assert.equal(callMember.dialed.some((leg) => leg.memberId === 'm-a'), false);
});

test('any health other than reachable/empty (e.g. degraded) is not dialled \u2014 the SHARED predicate', async () => {
  const rows = { machines: [memberRow(SELF), memberRow('m-deg', 'degraded')] };
  const pool = poolDouble([SELF, 'm-deg']);
  const callMember = recordingCallMember();
  const rt = createPopulationReadthrough({ machineRegistry: () => rows, pool, identity: SELF, isLoopbackRequest: () => true, callMember });

  const res = await rt.handleMemberFanout(localReq(), fanoutBody());

  assert.deepEqual(callMember.dialed, [], 'a row recorded as anything but reachable is never dialled');
  assert.deepEqual(res.body.members, [{ instanceId: 'm-deg', name: 'm-deg', ok: false, code: 'member_unreachable', ms: 0 }]);
});

test('an UNWIRED isDialable treats every member as dialable (today\u2019s behaviour)', async () => {
  // A bare ctx with NO `isDialable`: the same four rows must ALL be dialled \u2014 the absent predicate is
  // "dialable", never "refuse". This pins the default so an older wiring keeps working.
  const rows = [memberRow('m-a', 'unreachable'), memberRow('m-b', 'reachable'), memberRow('m-c', 'degraded')];
  const dialed = [];
  const ctx = {
    classifyCaller: () => ({ ok: true, kind: 'local' }),
    validateRequest: (body) => ({ ok: true, operation: body.operation, payload: body.payload }),
    selfInstanceId: () => SELF,
    isFanoutMember: () => true,
    machineRows: () => rows,
    callMember: (operation, envelope, memberId) => {
      dialed.push({ memberId });
      return Promise.resolve({ ok: true, result: { ok: true, result: { rows: [] }, instanceId: memberId } });
    },
    ID_RE: /^[A-Za-z0-9_-]{1,160}$/,
    WIRE_VERSION,
    nowMs: () => Date.now(),
    readHomePosition: () => null,
    ok: (body) => ({ status: 200, body }),
    refuse: (code, extra) => ({ status: 400, body: { ok: false, code, ...(extra || {}) } }),
    RESPONSE_MAX_BYTES: 1024 * 1024,
  };
  const { handleMemberFanout } = createMemberRead(ctx);

  const res = await handleMemberFanout(localReq(), fanoutBody({ deadlineMs: 1000 }));

  assert.deepEqual(dialed.map((leg) => leg.memberId), ['m-a', 'm-b', 'm-c'], 'no isDialable \u21d2 every member is dialled');
  assert.equal(res.body.members.every((m) => m.ok === true), true);
});

// \u2500\u2500 The lane-outcome LEDGER op \u2500\u2500\u2500\u2500
//
// The ledger op joins the fan-out vocabulary and is served from THIS CTM's own core database
// (`program_lane_outcomes`), never from a co-located Memda brain. The two things this file pins are
// its CLOSED payload surface and the one shape that differs from every other op: the local box
// is a member of its own fan-out (its rows live in its own CTM, not in the brain the loopback read
// already serves).

const LEDGER_BODY = (payload = {}) => ({ v: WIRE_VERSION, operation: 'lane_outcomes.list', payload });

test('lane_outcomes.list refuses an unknown payload key BEFORE dispatch, on BOTH envelopes', () => {
  const { rt, dialed } = instance();
  const cases = [
    [{ offset: 10 }, 'population_read_forbidden_field'],
    [{ order: 'asc' }, 'population_read_forbidden_field'],
    [{ columns: 'ticket_id' }, 'population_read_forbidden_field'],
    [{ sql: 'SELECT 1' }, 'population_read_forbidden_field'],
    [{ limit: 5001 }, 'population_read_payload_invalid'],
    [{ limit: 0 }, 'population_read_payload_invalid'],
    [{ limit: 1.5 }, 'population_read_payload_invalid'],
    [{ limit: '100' }, 'population_read_payload_invalid'],
    [{ since: 'yesterday' }, 'population_read_payload_invalid'],
  ];
  for (const [payload, code] of cases) {
    const plain = rt.validateRequest(LEDGER_BODY(payload));
    assert.equal(plain.ok, false, JSON.stringify(payload));
    assert.equal(plain.body.code, code, JSON.stringify(payload));
    // \u2026and the same key is refused on the fan-out envelope (the second half of the same closed surface).
    const fanout = rt.validateRequest({ ...LEDGER_BODY(payload), scope: 'members' }, { fanout: true });
    assert.equal(fanout.ok, false, JSON.stringify(payload));
    assert.equal(fanout.body.code, code, JSON.stringify(payload));
  }
  // The exact projection is admitted, and every narrowing value is optional. The ledger op is
  // fan-out-only, so an ADMITTED body names `scope:'members'`; a scope-less one is
  // refused by name (asserted in the dedicated test below), never admitted.
  assert.equal(rt.validateRequest({ ...LEDGER_BODY(), scope: 'members' }).ok, true);
  assert.equal(rt.validateRequest({ ...LEDGER_BODY({ since: '2026-11-01T00:00:00.000Z', limit: 100 }), scope: 'members' }).ok, true);
  assert.equal(rt.validateRequest({ ...LEDGER_BODY({ limit: 5000 }), scope: 'members' }).ok, true);
  assert.equal(dialed.length, 0, 'validation never dials');
});

test('a fan-out carrying an unknown payload key dials NOTHING (refused before dispatch)', async () => {
  const { rt, dialed } = instance();
  const res = await rt.handleMemberFanout(localReq(), { v: WIRE_VERSION, operation: 'lane_outcomes.list', payload: { offset: 1 }, scope: 'members' });
  assert.equal(res.status, 400);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.code, 'population_read_forbidden_field');
  assert.deepEqual(dialed, [], 'no leg is dialled for a refused payload');
});

test('a lane_outcomes.list fan-out serves THIS machine\u2019s OWN ledger as the first leg', async () => {
  const rows = [{ ticket_id: 'T-self-1', machine_id: SELF, label: 'delivered' }];
  // SQL-aware double: the refresh's own `settled = 0` probe finds nothing, the read returns the rows.
  const db = { prepare: (sql) => ({ all: () => (/settled = 0/.test(sql) ? [] : rows) }) };
  const callMember = recordingCallMember();
  const rt = createPopulationReadthrough({
    machineRegistry: () => registryRows(), pool: poolDouble(), identity: SELF,
    isLoopbackRequest: () => true, ledgerDb: () => db, callMember,
  });
  const res = await rt.handleMemberFanout(localReq(), { v: WIRE_VERSION, operation: 'lane_outcomes.list', payload: { limit: 200 }, scope: 'members' });

  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.members[0].instanceId, SELF, 'this box is its own first member for the ledger');
  assert.equal(res.body.members[0].ok, true);
  assert.deepEqual(res.body.members[0].result.rows, rows);
  assert.equal(res.body.members[0].result.machine_id, SELF);
  // \u2026and the peer leg is unchanged (one real pool member, riding the member-read op).
  assert.deepEqual(res.body.members.slice(1).map((member) => member.instanceId), [MEMBER_A]);
  assert.deepEqual(callMember.dialed.map((leg) => leg.memberId), [MEMBER_A], 'self is served locally, never dialled');
  assert.equal(callMember.dialed[0].envelope.payload.limit, 200, 'the ledger leg keeps its own larger page ceiling');
  // The ledger op is fan-out-only, so a peer leg carries `scope:'members'` too \u2014 the
  // peer's own validateRequest admits it (and refuses a scope-less ledger read by name). No OTHER op's
  // leg grows the field.
  assert.equal(callMember.dialed[0].envelope.scope, 'members');
});

test('lane_outcomes.list is fan-out-only \u2014 a plain (home) read is refused BY NAME, before dispatch', async () => {
  const { rt, dialed } = instance();

  // The home path: no `scope`. This is the exact shape the co-located Memda home dispatcher has no
  // handler for, so the op is refused HERE rather than forwarded and refused downstream.
  const plain = rt.validateRequest(LEDGER_BODY({ limit: 10 }));
  assert.equal(plain.ok, false);
  assert.equal(plain.body.code, 'population_read_scope_required');
  assert.equal(plain.status, 400);

  // The end-to-end route refuses it too, before any dispatch or dial.
  const served = await rt.handleRead(localReq(), LEDGER_BODY({ limit: 10 }));
  assert.equal(served.status, 400);
  assert.equal(served.body.code, 'population_read_scope_required');
  assert.deepEqual(dialed, [], 'a plain ledger read never dials');

  // A body that names `scope:'members'` travels \u2014 this is exactly how a per-member leg arrives.
  assert.equal(rt.validateRequest({ ...LEDGER_BODY({}), scope: 'members' }).ok, true);
  assert.equal(rt.validateRequest({ ...LEDGER_BODY({}), scope: 'members' }, { fanout: true }).ok, true);
  // Any OTHER scope value is refused by the same rule (never forwarded as a home read).
  const otherScope = rt.validateRequest({ ...LEDGER_BODY({}), scope: 'all' });
  assert.equal(otherScope.ok, false);
  assert.equal(otherScope.body.code, 'population_read_scope_required');
  // \u2026and the op is still in the closed vocabulary (this is a SCOPE rule, not a vocabulary removal).
  assert.equal(POPULATION_READ_OPERATIONS.includes('lane_outcomes.list'), true);
});

// Lead policy: the ledger projection names the v89 policy columns where the table has them, and narrows
// to the old columns on a pre-v89 member, so that member still serves its rows instead of an empty page.
test('ledgerProjection: the v89 columns are selected where present, and a pre-v89 table still serves its rows', () => {
  const Database = require('better-sqlite3');
  const { ledgerProjection } = require('../lib/ledger-projection');
  const { ensureProgramLaneOutcomesSchema } = require('../lib/migrations/v78-program-lane-outcomes');
  const { ensureLaneOutcomePolicyColumnsSchema } = require('../lib/migrations/v89-lane-outcome-policy-columns');
  const wanted = ['ticket_id', 'label', 'cell', 'pair_key', 'lead_role'];
  const legacy = new Database(':memory:');
  const current = new Database(':memory:');
  try {
    ensureProgramLaneOutcomesSchema({ getDb: () => legacy });
    assert.deepEqual(ledgerProjection(legacy, wanted), ['ticket_id', 'label'], 'a pre-v89 table drops only the columns it lacks');
    ensureLaneOutcomePolicyColumnsSchema({ getDb: () => current });
    assert.deepEqual(ledgerProjection(current, wanted), wanted, 'a v89 table selects every requested column, in order');
    const noTable = new Database(':memory:');
    assert.deepEqual(ledgerProjection(noTable, wanted), wanted, 'no ledger table yet keeps the fixed projection');
    noTable.close();
  } finally {
    legacy.close();
    current.close();
  }
});

// ── The routing-EVIDENCE op ──────
//
// `routing_measurements.list` joins the fan-out vocabulary exactly as the ledger did and is served from
// THIS CTM's own core database (the three routing-measurement tables), never from a co-located Memda brain. This file
// pins its CLOSED payload surface, that it is fan-out-only (like the ledger), and the fresh-install
// shape: a handle WITHOUT the routing tables answers EMPTY lists, never a refusal. The rows travel AS
// THE STORE HOLDS THEM (model/route stay opaque strings; `findings_json` stays JSON text), so the
// fold that consumes them builds its own `computeRule` row shape.

const MEASUREMENTS_OP = 'routing_measurements.list';
const MEASUREMENTS_BODY = (payload = {}) => ({ v: WIRE_VERSION, operation: MEASUREMENTS_OP, payload });

test('routing_measurements.list is registered and its payload surface is CLOSED (read-only)', () => {
  const { rt, dialed } = instance();
  assert.equal(POPULATION_READ_OPERATIONS.includes(MEASUREMENTS_OP), true, 'the op is in the closed vocabulary');

  const cases = [
    [{ offset: 10 }, 'population_read_forbidden_field'],
    [{ order: 'asc' }, 'population_read_forbidden_field'],
    [{ columns: 'item_id' }, 'population_read_forbidden_field'],
    [{ sql: 'SELECT 1' }, 'population_read_forbidden_field'],
    [{ limit: 5001 }, 'population_read_payload_invalid'],
    [{ limit: 0 }, 'population_read_payload_invalid'],
    [{ limit: 1.5 }, 'population_read_payload_invalid'],
    // A narrowing axis is a bounded STRING; a non-string value is named here, never silently dropped by
    // the reader (an absent/null axis is the ordinary "no narrowing" case, asserted just below).
    [{ role: 7 }, 'population_read_payload_invalid'],
    [{ job: '' }, 'population_read_payload_invalid'],
    [{ condition_key: {} }, 'population_read_payload_invalid'],
  ];
  for (const [payload, code] of cases) {
    const plain = rt.validateRequest({ ...MEASUREMENTS_BODY(payload), scope: 'members' });
    assert.equal(plain.ok, false, JSON.stringify(payload));
    assert.equal(plain.body.code, code, JSON.stringify(payload));
    // …and the same key is refused on the home envelope too (one closed surface, both directions).
    const home = rt.validateRequest(MEASUREMENTS_BODY(payload));
    assert.equal(home.ok, false, JSON.stringify(payload));
  }
  // The exact projection is admitted, with every narrowing axis optional — and null means "no narrowing".
  assert.equal(rt.validateRequest({ ...MEASUREMENTS_BODY(), scope: 'members' }).ok, true);
  assert.equal(rt.validateRequest({
    ...MEASUREMENTS_BODY({ role: 'reviewer', job: 'bugfix/judgement/ordinary', condition_key: 'repo=probe', limit: 200 }),
    scope: 'members',
  }).ok, true);
  assert.equal(rt.validateRequest({
    ...MEASUREMENTS_BODY({ role: null, job: null, condition_key: null }), scope: 'members',
  }).ok, true, 'null is "absent", the same as the ledger op’s `since`');
  assert.equal(dialed.length, 0, 'validation never dials');
});

test('the op is fan-out-only — a plain (home) read is refused BY NAME, before dispatch', async () => {
  const { rt, dialed } = instance();
  const plain = rt.validateRequest(MEASUREMENTS_BODY({ limit: 10 }));
  assert.equal(plain.ok, false);
  assert.equal(plain.body.code, 'population_read_scope_required');
  assert.equal(plain.status, 400);

  const served = await rt.handleRead(localReq(), MEASUREMENTS_BODY({ limit: 10 }));
  assert.equal(served.status, 400);
  assert.equal(served.body.code, 'population_read_scope_required');
  assert.deepEqual(dialed, [], 'a plain routing-evidence read never dials');
});

test('on a db WITHOUT the routing tables the page is EMPTY (never a refusal), and this box is its own first leg', async () => {
  const Database = require('better-sqlite3');
  const emptyDb = new Database(':memory:');
  const callMember = recordingCallMember();
  try {
    const rt = createPopulationReadthrough({
      machineRegistry: () => registryRows(), pool: poolDouble(), identity: SELF,
      isLoopbackRequest: () => true, routingDb: () => emptyDb, callMember,
    });
    const res = await rt.handleMemberFanout(localReq(), { ...MEASUREMENTS_BODY({ limit: 200 }), scope: 'members' });

    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.members[0].instanceId, SELF, 'this box serves its own evidence first');
    assert.equal(res.body.members[0].ok, true);
    assert.deepEqual(res.body.members[0].result.studies, [], 'no tables ⇒ empty, never a throw');
    assert.deepEqual(res.body.members[0].result.labels, []);
    assert.deepEqual(res.body.members[0].result.measurements, []);
    assert.equal(res.body.members[0].result.truncated, false);
    assert.equal(callMember.dialed[0].envelope.operation, MEASUREMENTS_OP, 'the peer leg carries the same op');
    assert.equal(callMember.dialed[0].envelope.scope, 'members');
  } finally {
    emptyDb.close();
  }
});

test('with the routing-measurement tables present, the studies/labels/measurements travel as the store holds them', async () => {
  const Database = require('better-sqlite3');
  const { ensureRoutingMeasurementsSchema } = require('../lib/migrations/v93-routing-measurements');
  const db = new Database(':memory:');
  const callMember = recordingCallMember();
  try {
    ensureRoutingMeasurementsSchema({ getDb: () => db });
    db.prepare(`INSERT INTO routing_studies
      (id, name, revision, role, condition_key, incumbent_model, incumbent_route, stage, grader_json, source_root)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run('rs_test0000001', 'reviewer-cal', 1, 'reviewer', 'repo=probe', 'model-inc', '', 'imported', '[{"id":"g1"}]', '/fixture');
    db.prepare('INSERT INTO routing_item_labels (study_id, item_id, truth, label_quality, reason) VALUES (?, ?, ?, ?, ?)')
      .run('rs_test0000001', 'item-1', 'defect', 'ok', 'ok');
    db.prepare(`INSERT INTO routing_measurements
      (id, study_id, item_id, job, role, model, route, harness, effort, condition_key, verdict, resolved, findings_json, best_grade, cost_usd, cost_source, provenance_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('rm_test0000000001', 'rs_test0000001', 'item-1', 'bugfix/judgement/ordinary', 'reviewer', 'model-a', '', '', '', 'repo=probe', 'request_changes', null, '[{"grade":"right"}]', 'right', 0.5, 'budget_ledger', '{}');

    const rt = createPopulationReadthrough({
      machineRegistry: () => registryRows(), pool: poolDouble(), identity: SELF,
      isLoopbackRequest: () => true, routingDb: () => db, callMember,
    });
    const res = await rt.handleMemberFanout(localReq(), { ...MEASUREMENTS_BODY({ role: 'reviewer' }), scope: 'members' });

    const result = res.body.members[0].result;
    assert.equal(res.body.members[0].ok, true);
    assert.equal(result.studies.length, 1);
    assert.equal(result.studies[0].incumbent_model, 'model-inc');
    assert.equal(result.labels.length, 1);
    assert.equal(result.labels[0].truth, 'defect');
    assert.equal(result.measurements.length, 1);
    // The row travels AS STORED: the findings stay JSON text and the model/route stay opaque strings.
    assert.equal(typeof result.measurements[0].findings_json, 'string');
    assert.equal(result.measurements[0].model, 'model-a');
    assert.equal(result.measurements[0].study_id, 'rs_test0000001');
    assert.equal(result.truncated, false);
  } finally {
    db.close();
  }
});

test('an unreadable routing-evidence handle is refused BY NAME (never a fabricated empty page)', async () => {
  const rt = createPopulationReadthrough({
    machineRegistry: () => registryRows(), pool: poolDouble(), identity: SELF,
    isLoopbackRequest: () => true, routingDb: () => null, callMember: recordingCallMember(),
  });
  const res = await rt.handleMemberFanout(localReq(), { ...MEASUREMENTS_BODY(), scope: 'members' });
  assert.equal(res.body.members[0].ok, false);
  assert.equal(res.body.members[0].code, 'population_read_home_unavailable');
});
