'use strict';
// @test-inputs: ../tools/test-admission-policy.js
//
// The INTERACTIVE RESERVE is a pure policy rule: R cpu slots of the port-less ceiling are kept for
// rows with no landing role and no background flag (an ordinary session gate or the nightly), so a
// commit gate's first slot can be admitted while a verifier or landing row waits. This file pins the
// pure decisions only -- `interactiveReserveSlots`, `isInteractive`, and `selectRequest`'s ordering
// with and without a `reserveState`. It spawns nothing (no child_process, no server, no broker dir):
// every case is a direct call.
//
// All fixtures are synthetic: made-up tenant ids, made-up cpu ceilings and tickets, no real host,
// session, person or business scenario.
//
// Tier: unit.

const assert = require('node:assert/strict');
const test = require('node:test');

const { selectRequest, interactiveReserveSlots, isInteractive } = require('../tools/test-admission-policy');

// Mirrors what the broker writes on a queue row (tools/test-slot-broker/init/02.js#_claimDir): every
// row carries `role` (an explicit null for a session) and only a background tenant carries
// `background: true`.
const row = (spec) => ({
  id: spec.id, ticket: spec.ticket, state: 'REQUESTED', tenantId: spec.tenantId || spec.id,
  role: spec.role === undefined ? null : spec.role, background: spec.background,
  protected: !!spec.protected, resource: spec.resource || { cpuSlots: 1, memoryBytes: 10 },
  bypasses: 0, bypassAllowance: 1,
});

// The same selection the broker performs, with capacity wide open unless `extra` narrows it.
const select = (requests, extra = {}) => selectRequest({
  requests, allocations: {}, limits: { cpuSlots: 15, memoryBytes: 1_000 }, fits: () => true, ...extra,
})?.id ?? null;

// ================================================================================================
// The reserve arithmetic and the switch (default ON in source, '0' disables)
// ================================================================================================

test('unset and empty read the default max(2, floor(C/5))', () => {
  assert.equal(interactiveReserveSlots(20, {}), 4, 'C=20 -> 4');
  // An omitted env falls back to process.env (the documented default); assert the fallback itself so
  // the case stays true even when the runner exports the kill switch for the whole suite.
  assert.equal(interactiveReserveSlots(20, undefined), interactiveReserveSlots(20, process.env), 'no env argument falls back to process.env');
  assert.equal(interactiveReserveSlots(20, { CTM_TEST_INTERACTIVE_RESERVE: '' }), 4, 'empty string is the default');
  assert.equal(interactiveReserveSlots(10, {}), 2, 'floor(10/5) = 2, and never below 2');
  assert.equal(interactiveReserveSlots(4, {}), 2, 'a tiny host still keeps at least 2');
});

test("the literal '0' disables the reserve", () => {
  assert.equal(interactiveReserveSlots(20, { CTM_TEST_INTERACTIVE_RESERVE: '0' }), 0);
  assert.equal(interactiveReserveSlots(4, { CTM_TEST_INTERACTIVE_RESERVE: '0' }), 0);
});

test('a non-negative integer overrides the default, clamped to C - 1', () => {
  assert.equal(interactiveReserveSlots(20, { CTM_TEST_INTERACTIVE_RESERVE: '6' }), 6);
  assert.equal(interactiveReserveSlots(20, { CTM_TEST_INTERACTIVE_RESERVE: '1' }), 1);
  assert.equal(interactiveReserveSlots(20, { CTM_TEST_INTERACTIVE_RESERVE: '99' }), 19, 'clamped to C - 1');
  assert.equal(interactiveReserveSlots(2, { CTM_TEST_INTERACTIVE_RESERVE: '99' }), 1, 'C=2 clamps to 1');
});

test('an invalid value falls back to the default', () => {
  assert.equal(interactiveReserveSlots(20, { CTM_TEST_INTERACTIVE_RESERVE: 'x' }), 4);
  assert.equal(interactiveReserveSlots(20, { CTM_TEST_INTERACTIVE_RESERVE: '-1' }), 4, 'a negative integer is invalid');
  assert.equal(interactiveReserveSlots(20, { CTM_TEST_INTERACTIVE_RESERVE: '2.5' }), 4, 'a non-integer is invalid');
});

test('isInteractive is no landing role and not background', () => {
  assert.equal(isInteractive(row({ id: 's', ticket: 1 })), true, 'a session row');
  assert.equal(isInteractive(row({ id: 's', ticket: 1, role: null })), true, 'an explicit null role');
  assert.equal(isInteractive(row({ id: 'v', ticket: 1, role: 'verifier' })), false);
  assert.equal(isInteractive(row({ id: 't', ticket: 1, role: 'train' })), false);
  assert.equal(isInteractive(row({ id: 'l', ticket: 1, role: 'landing' })), false);
  assert.equal(isInteractive(row({ id: 'n', ticket: 1, background: true })), false, 'a background/nightly row');
  assert.equal(isInteractive(row({ id: 'n', ticket: 1, role: null, background: true })), false, 'background beats a null role');
});

// ================================================================================================
// The reserve exemption; a verifier or a train row, equally
// ================================================================================================

for (const [label, waitingRole] of [['verifier', 'verifier'], ['train', 'train']]) {
  test(`a session row is admitted inside the reserve ahead of a waiting ${label} row`, () => {
    const waiting = row({ id: 'waiting', ticket: 1, role: waitingRole });
    const session = row({ id: 'session', ticket: 2 });
    const reqs = [waiting, session];

    // Reserve open: the session row is selected even though the ${label} row is REQUESTED and fits.
    assert.equal(select(reqs, { reserveState: { reserve: 4, interactiveHeld: 0 } }), 'session',
      `reserve open: the session takes a reserve slot ahead of the ${label}`);
    // Reserve full: the ${label} row wins back its precedence (landing unchanged outside the reserve).
    assert.equal(select(reqs, { reserveState: { reserve: 4, interactiveHeld: 4 } }), 'waiting',
      `reserve full: the ${label} keeps its precedence`);
    // No reserveState at all: today's order, bit-for-bit.
    assert.equal(select(reqs), 'waiting', `no reserveState: the ${label} row is selected as today`);
    // Request-list order never matters.
    assert.equal(select([session, waiting], { reserveState: { reserve: 4, interactiveHeld: 0 } }), 'session');
  });
}

test("reserve 0 disables the exemption (the '0' switch reaches the policy through reserveState)", () => {
  const verifier = row({ id: 'v', ticket: 1, role: 'verifier' });
  const session = row({ id: 'session', ticket: 2 });
  assert.equal(select([verifier, session], { reserveState: { reserve: 0, interactiveHeld: 0 } }), 'v');
});

test('a session row that does not fit the reserve does not jump a fitting verifier', () => {
  const verifier = row({ id: 'v', ticket: 1, role: 'verifier', resource: { cpuSlots: 1, memoryBytes: 10 } });
  const session = row({ id: 'session', ticket: 2, resource: { cpuSlots: 2, memoryBytes: 10 } });
  // Only ONE reserve slot is free: the 2-slot session does not fit it, so the 1-slot verifier is served.
  const fits = (item) => item.resource.cpuSlots <= 1;
  assert.equal(select([verifier, session], { fits, reserveState: { reserve: 4, interactiveHeld: 0 } }), 'v');
});

// ================================================================================================
// Inside the reserve, a lease-less interactive tenant is served first
// ================================================================================================

test('two interactive tenants inside the reserve -- the one holding no allocation is selected', () => {
  const a = row({ id: 'A', ticket: 1, tenantId: 'a' });
  const b = row({ id: 'B', ticket: 2, tenantId: 'b' });
  const allocations = { a: { cpuSlots: 1 }, b: { cpuSlots: 0 } };
  assert.equal(select([a, b], { allocations, reserveState: { reserve: 4, interactiveHeld: 0 } }), 'B',
    'B holds no slot, so it is served before A even though A has the older ticket');
  // With A lease-less and B holding, the lease-less A is served first -- the rule is symmetric.
  const allocations2 = { a: { cpuSlots: 0 }, b: { cpuSlots: 3 } };
  assert.equal(select([a, b], { allocations: allocations2, reserveState: { reserve: 4, interactiveHeld: 0 } }), 'A');
  // Two lease-less interactive tenants: ticket order decides.
  assert.equal(select([a, b], { allocations: { a: { cpuSlots: 0 }, b: { cpuSlots: 0 } }, reserveState: { reserve: 4, interactiveHeld: 0 } }), 'A');
});
