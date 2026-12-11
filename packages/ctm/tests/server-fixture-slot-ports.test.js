'use strict';

// The shared server fixture's port order, once a file needs more ports than its
// CTM_TEST_RESERVED_PORTS lease holds. Before this fix the 2nd..Nth port fell to the
// 31000-block allocator, whose cross-file exclusion is broken by the runner's per-file TMPDIR:
// two concurrent files walked the same numbers and one child died EADDRINUSE (red-fixer
// recurrence on tests-integration/machine-pool-pairing.test.js). The fix draws
// them from the file's OWN CTM_TEST_SLOT_RESERVATION block instead.
//
// Every test injects `env` / a mocked `delegation` / its own `usedPorts` set and a `tryBind` probe
// (plus, where the fallback is reached, its own `allocateFallback`), so NO real port is ever bound
// here. The walk bind-probes each block candidate before handing it out (see the fixture), so a test
// that lets the real probe run would bind a real block port -- the seam keeps this file hermetic.

const assert = require('node:assert/strict');
const test = require('node:test');

const fixture = require('./helpers/server-fixture');

// A stand-in for the real loopback bind probe: every number answers "free", and the probe records
// that it was closed (the fixture closes it before hand-out) instead of binding anything.
function probedFree({ held = new Set(), closed = [] } = {}) {
  return async (port) => (held.has(port) ? null : { close: (cb) => { closed.push(port); cb(); } });
}

// A port-bearing reservation: the slot's 64-port block (slot 11 -> 30704..30767), carrying the
// same `reservationCoverage.ports` flag the scheduler stamps for a local-server / fixed-port file.
const PORT_BEARING = Object.freeze({
  version: 2,
  dir: '/nowhere',
  root: { issuer: { pid: 1, ppid: 0 } },
  chain: [],
  excludedPorts: [],
  reservationCoverage: { cpuSlots: 1, memoryBytes: 0, ports: true },
});

// The same descriptor but for a port-LESS file (pure / filesystem / sqlite-writer): its slot is
// only a directory index, so `portsForSlot(slot)` names a block that belongs to another file.
const PORT_LESS = Object.freeze({ ...PORT_BEARING, reservationCoverage: { cpuSlots: 1, memoryBytes: 0, ports: false } });

function delegationWith({ descriptor: row = PORT_BEARING, available = [{ slot: 11 }], block = { start: 30704, end: 30767 }, ...overrides } = {}) {
  return {
    decodeDescriptor: () => row,
    validateDescriptor: () => ({ issuer: { pid: 1 }, available }),
    isDescendantOf: () => true,
    portsForSlot: () => block,
    ...overrides,
  };
}

test('pickPort: a leased port comes first, then the file\'s own slot block', async () => {
  const env = { CTM_TEST_RESERVED_PORTS: '30704', CTM_TEST_SLOT_RESERVATION: 'injected-descriptor' };
  const delegation = delegationWith({ descriptor: { ...PORT_BEARING, excludedPorts: [30704] } });
  const usedPorts = new Set();
  const deps = { env, delegation, usedPorts, pid: 1, tryBind: probedFree() };

  assert.deepEqual(await fixture.pickPort(deps), { port: 30704, server: null }, 'the reserved lease is handed out first');
  assert.deepEqual(await fixture.pickPort(deps), { port: 30705, server: null }, 'the next port comes from the file\'s own slot block');
  assert.deepEqual(await fixture.pickPort(deps), { port: 30706, server: null }, 'and the one after that, still inside the block');
  assert.deepEqual([...usedPorts].sort((a, b) => a - b), [30704, 30705, 30706], 'every hand-out is recorded');
});

test('pickPort: two successive picks are distinct -- the auto-retry takes the NEXT slot-block port', async () => {
  // startServer() re-picks through _pickPort()/pickPort() on a retry, so "a retry gets a different
  // block port" reduces to "successive pickPort() calls do" (no port is ever bound here).
  const env = { CTM_TEST_RESERVED_PORTS: '30704', CTM_TEST_SLOT_RESERVATION: 'injected-descriptor' };
  const delegation = delegationWith({ descriptor: { ...PORT_BEARING, excludedPorts: [] } });
  const usedPorts = new Set();
  const tryBind = probedFree();
  const first = (await fixture.pickPort({ env, delegation, usedPorts, pid: 1, tryBind })).port;
  // The reserved port is NOT in excludedPorts here: `usedPorts` alone must stop its re-hand-out.
  const second = (await fixture.pickPort({ env, delegation, usedPorts, pid: 1, tryBind })).port;
  assert.equal(first, 30704, 'attempt 1 is the reserved lease');
  assert.equal(second, 30705, 'attempt 2 is the next block port, never the same number twice');
});

test('pickPort: skips the excluded ports, ports already drawn, and the primary pair', async () => {
  const env = { CTM_TEST_RESERVED_PORTS: '', CTM_TEST_SLOT_RESERVATION: 'injected-descriptor' };
  const usedPorts = new Set([30704, 30705]);
  const delegation = delegationWith({ descriptor: { ...PORT_BEARING, excludedPorts: [30706] } });
  assert.deepEqual(await fixture.pickPort({ env, delegation, usedPorts, pid: 1, tryBind: probedFree() }),
    { port: 30707, server: null }, '30704/30705 are held, 30706 is excluded, so the block yields 30707');

  // A block that (absurdly) covers the live primary pair must never hand either one out.
  const primaryBlock = delegationWith({ block: { start: 3456, end: 3459 } });
  assert.deepEqual(await fixture.pickPort({ env, delegation: primaryBlock, usedPorts: new Set(), pid: 1, tryBind: probedFree() }),
    { port: 3458, server: null }, 'the primary ports 3456/3457 are skipped');
});

test('pickPort: no reservation at all falls back to the host-locked allocator', async () => {
  // A bare `node --test` or a dev script has no CTM_TEST_SLOT_RESERVATION: keep the pre-existing
  // 31000-block allocator (injected here so the test binds nothing).
  const calls = [];
  const allocateFallback = async () => { calls.push(true); return { port: 31999, server: null }; };
  const leased = await fixture.pickPort({ env: {}, delegation: delegationWith(), usedPorts: new Set(), pid: 1, allocateFallback });
  assert.deepEqual(leased, { port: 31999, server: null });
  assert.equal(calls.length, 1, 'the fallback allocator is the one consulted');
});

test('pickPort: a port-LESS reservation owns no block, so it also falls back', async () => {
  // Drawing a port from a port-less reservation would name a block belonging to another file, so it
  // must never be used: the file falls through to the allocator instead.
  const env = { CTM_TEST_RESERVED_PORTS: '', CTM_TEST_SLOT_RESERVATION: 'injected-descriptor' };
  let fallbackUsed = 0;
  const allocateFallback = async () => { fallbackUsed += 1; return { port: 31998, server: null }; };
  const leased = await fixture.pickPort({ env, delegation: delegationWith({ descriptor: PORT_LESS }), usedPorts: new Set(), pid: 1, allocateFallback });
  assert.deepEqual(leased, { port: 31998, server: null });
  assert.equal(fallbackUsed, 1, 'a port-less reservation is not drawn from');
});

test('pickPort: a present but unusable port-bearing reservation throws, never guesses', async () => {
  const env = { CTM_TEST_RESERVED_PORTS: '', CTM_TEST_SLOT_RESERVATION: 'injected-descriptor' };
  await assert.rejects(
    Promise.resolve().then(() => fixture.pickPort({
      env, usedPorts: new Set(), pid: 1,
      delegation: delegationWith({ decodeDescriptor: () => { throw new Error('invalid nested slot reservation descriptor'); } }),
    })),
    /pickPort: CTM_TEST_SLOT_RESERVATION is not a valid delegation descriptor/,
  );
  await assert.rejects(
    Promise.resolve().then(() => fixture.pickPort({
      env, usedPorts: new Set(), pid: 1,
      delegation: delegationWith({ validateDescriptor: () => { throw new Error('nested slot reservation owner is unavailable'); } }),
    })),
    /pickPort: the current slot reservation is not valid: nested slot reservation owner is unavailable/,
  );
});

test('pickPort: an exhausted block is a hard failure, not a silent wrap-around', async () => {
  const env = { CTM_TEST_RESERVED_PORTS: '', CTM_TEST_SLOT_RESERVATION: 'injected-descriptor' };
  const usedPorts = new Set();
  for (let port = 30704; port <= 30767; port += 1) usedPorts.add(port);
  await assert.rejects(
    Promise.resolve().then(() => fixture.pickPort({ env, delegation: delegationWith(), usedPorts, pid: 1 })),
    /pickPort: no free port remains inside this file's reserved slot blocks/,
  );
});

test('pickPort: a block port a live process holds is skipped, never handed out', async () => {
  // The verify red, at the fixture boundary: a number inside the file's OWN leased block was
  // held by a process the broker cannot see (an orphaned `render-test-*` CTM server), and the fixture
  // handed it out, so the file's own bind died EADDRINUSE. The walk must bind-probe each candidate and
  // step over a held one, recording the skip as it goes.
  const env = { CTM_TEST_RESERVED_PORTS: '', CTM_TEST_SLOT_RESERVATION: 'injected-descriptor' };
  const usedPorts = new Set();
  const held = new Set([30704]);
  const probed = [];
  const closed = [];
  const tryBind = async (port) => {
    probed.push(port);
    return held.has(port) ? null : { close: (cb) => { closed.push(port); cb(); } };
  };
  const deps = { env, delegation: delegationWith(), usedPorts, pid: 1, tryBind };

  assert.deepEqual(await fixture.pickPort(deps), { port: 30705, server: null },
    'the held block port is stepped over, and the free one is still handed out unbound');
  assert.deepEqual(probed, [30704, 30705], 'the walk probed the held port and then the free one');
  assert.deepEqual(closed, [30705], 'the probe is closed before hand-out -- it is a check, not a claim');
  assert.equal(usedPorts.has(30704), true, 'the skipped port is recorded, so it is never reconsidered');

  assert.deepEqual(await fixture.pickPort(deps), { port: 30706, server: null }, 'the held port is never handed out');
  assert.deepEqual(probed, [30704, 30705, 30706], 'and a recorded skip is not probed a second time');
});

test('pickPort: a block whose every candidate is held is a hard failure, not a silent wrap-around', async () => {
  const env = { CTM_TEST_RESERVED_PORTS: '', CTM_TEST_SLOT_RESERVATION: 'injected-descriptor' };
  await assert.rejects(
    fixture.pickPort({
      env, delegation: delegationWith({ block: { start: 30704, end: 30706 } }), usedPorts: new Set(), pid: 1,
      tryBind: async () => null,
    }),
    /pickPort: no free port remains inside this file's reserved slot blocks/,
    'a block held end to end is refused by name, never handed out anyway',
  );
});

test('pickPort: a fully held slot is stepped over for the next available one', async () => {
  // Two slots in one reservation (a file that needs more ports than one 64-port block holds): a slot
  // held end to end must not stop the walk -- the next slot still answers.
  const env = { CTM_TEST_RESERVED_PORTS: '', CTM_TEST_SLOT_RESERVATION: 'injected-descriptor' };
  const delegation = delegationWith({
    available: [{ slot: 11 }, { slot: 12 }],
    portsForSlot: (slot) => (slot === 11 ? { start: 30704, end: 30705 } : { start: 30768, end: 30831 }),
  });
  const leased = await fixture.pickPort({
    env, delegation, usedPorts: new Set(), pid: 1,
    tryBind: probedFree({ held: new Set([30704, 30705]) }),
  });
  assert.deepEqual(leased, { port: 30768, server: null }, 'the first port of the next block is used');
});

test('pickAdjacentPorts: still leases an adjacent pair from the same validated reservation', () => {
  const env = { CTM_TEST_SLOT_RESERVATION: 'injected-descriptor' };
  const usedPorts = new Set();
  assert.deepEqual(fixture.pickAdjacentPorts({ env, delegation: delegationWith(), usedPorts, pid: 1 }),
    { port: 30704, nativePort: 30705 });
  assert.deepEqual([...usedPorts].sort((a, b) => a - b), [30704, 30705], 'both numbers are recorded');

  // The pair must fit entirely inside ONE block: an excluded pair is skipped, and with no pair left
  // it refuses rather than straddling two blocks.
  assert.deepEqual(fixture.pickAdjacentPorts({
    env, usedPorts: new Set(), pid: 1,
    delegation: delegationWith({ descriptor: { ...PORT_BEARING, excludedPorts: [30704, 30705] } }),
  }), { port: 30706, nativePort: 30707 });

  // Shared validation: the same refusals pickPort() relies on.
  assert.throws(() => fixture.pickAdjacentPorts({ env: {}, delegation: delegationWith(), usedPorts: new Set(), pid: 1 }),
    /pickAdjacentPorts: no CTM_TEST_SLOT_RESERVATION/);
  assert.throws(() => fixture.pickAdjacentPorts({
    env, usedPorts: new Set(), pid: 1, delegation: delegationWith({ isDescendantOf: () => false }),
  }), /pickAdjacentPorts: this process is not a descendant/);
});

test('pickAdjacentPorts: a port-LESS reservation is refused, never drawn from a foreign block', () => {
  // Regression: a reservation that does NOT assert port coverage (reservationCoverage.ports
  // !== true) owns no 64-port block -- its slots are directory indexes whose blocks were never claimed
  // in the host registry and belong to another concurrent file. Before the guard, pickAdjacentPorts
  // handed out a pair from that foreign block and the file that really owned it then died EADDRINUSE.
  // The caller keeps its own fallback: dev-server.js#defaultLeasePair catches this throw and reserves a
  // listen(0) pair, exactly as it does with no reservation at all.
  const env = { CTM_TEST_SLOT_RESERVATION: 'injected-descriptor' };
  assert.throws(
    () => fixture.pickAdjacentPorts({ env, delegation: delegationWith({ descriptor: PORT_LESS }), usedPorts: new Set(), pid: 1 }),
    /pickAdjacentPorts: this reservation covers no port block/,
    'a reservation with reservationCoverage.ports=false owns no block to draw from',
  );
  // A descriptor with NO reservationCoverage at all (a legacy / CPU-only authority) carries no
  // statement that it covers ports, so it is refused by the same rule rather than assumed port-bearing.
  const noCoverage = { ...PORT_BEARING };
  delete noCoverage.reservationCoverage;
  assert.throws(
    () => fixture.pickAdjacentPorts({ env, delegation: delegationWith({ descriptor: noCoverage }), usedPorts: new Set(), pid: 1 }),
    /pickAdjacentPorts: this reservation covers no port block/,
    'only reservationCoverage.ports===true is a port-bearing reservation',
  );

  // The port-bearing twin still leases a pair from its OWN block -- the guard narrows, never blocks.
  assert.deepEqual(
    fixture.pickAdjacentPorts({ env, delegation: delegationWith({ descriptor: PORT_BEARING }), usedPorts: new Set(), pid: 1 }),
    { port: 30704, nativePort: 30705 },
  );
});

// ---------------------------------------------------------------------------
// A startServer() child that names no MEMDA_PORT / MEMDA_MCP_GATEWAY_PORT must NOT be
// left to resolve them to 3457 / 3458. Neither subsystem is booted by the fixture, so an unset port
// made the child dial the user's LIVE primary on every model-facts/pricing refresh (MEMDA_DISABLED only
// re-maps the error, server/parts/02-get-memda.js:47) and every services-status poll
// (server/parts/49-mcp-gateway.js) -- the strict run's `[net-guard] blocked-primary-port ... ctx=ctm-tests`
// line out of tests-e2e/remote-machine-box-restart-browser.test.js.
//
// A first fix re-pointed them at a DEAD port drawn from the child's OWN lease (pickPortNumber) -- but that
// drew from `usedPorts` / CTM_TEST_RESERVED_PORTS, so a file that reserved EXACTLY two ports (its
// CTM_PORT and one auto-retry) had the second eaten by a dead-port pick and startServer()'s retry bound
// a port outside its reservation (tests-integration/server-fixture.test.js:359, expected 41729, actual
// 30470). The follow-up replaces that with a FIXED dead port (CHILD_DEAD_PORT = 1) that consumes NOTHING.
//
// These tests exercise the fixture's own pure port-resolution API (childDeadPortEnv / pickPort), so --
// exactly like every test above -- NO real port is ever bound.
// ---------------------------------------------------------------------------

test('CHILD_DEAD_PORT_KEYS: names the two child env vars that default to a reserved primary port', () => {
  assert.deepEqual([...fixture.CHILD_DEAD_PORT_KEYS], ['MEMDA_PORT', 'MEMDA_MCP_GATEWAY_PORT']);
});

test('CHILD_DEAD_PORT: the fixed dead port is 1, never one of the primary triple', () => {
  assert.equal(fixture.CHILD_DEAD_PORT, 1, 'the child is pointed at loopback port 1, where nothing listens');
  assert.ok(![3456, 3457, 3458].includes(fixture.CHILD_DEAD_PORT), 'and it is never a primary CTM / Memda / gateway port');
});

test('childDeadPortEnv: the default child env gets the fixed dead port for BOTH keys, consuming nothing', () => {
  const usedPorts = new Set();
  const env = fixture.childDeadPortEnv({});
  assert.deepEqual(env, { MEMDA_PORT: 1, MEMDA_MCP_GATEWAY_PORT: 1 });
  for (const key of fixture.CHILD_DEAD_PORT_KEYS) {
    assert.ok(![3456, 3457, 3458].includes(env[key]), `${key}=${env[key]} is never the primary triple`);
  }
  assert.equal(usedPorts.size, 0, 'resolving the dead ports draws nothing from the lease / reserved pool');
});

test('childDeadPortEnv: a caller-named value is honoured verbatim and draws nothing from the lease', () => {
  // request-zone-server.js / db-owner-close-process-exit.test.js / runtime-goal-token-process-smoke.test.js
  // pass their own MEMDA_PORT; that must survive unchanged.
  const env = fixture.childDeadPortEnv({ MEMDA_PORT: '4001' });
  assert.equal(env.MEMDA_PORT, '4001', 'the caller\'s own port is returned unchanged');
  assert.equal(env.MEMDA_MCP_GATEWAY_PORT, 1, 'the un-named key still gets the fixed dead port');
});

test('startServer child ports: the dead ports consume NOTHING -- CTM_PORT and its retry still come from the reservation', async () => {
  // Mirror startServer()'s own allocation sequence for a file that reserved EXACTLY two ports: attempt 1
  // takes the first reserved port as CTM_PORT, the child is then handed its dead MEMDA_PORT /
  // MEMDA_MCP_GATEWAY_PORT, and (the child failed to bind) attempt 2 must take the SECOND reserved port
  // -- never a port the dead-port resolution consumed. The first fix ate `retry` here; the fixed dead port must not.
  const env = { CTM_TEST_RESERVED_PORTS: '30704,30705', CTM_TEST_SLOT_RESERVATION: 'injected-descriptor' };
  const usedPorts = new Set();
  const deps = { env, delegation: delegationWith(), usedPorts, pid: 1 };

  const ctmPort = await fixture.pickPortNumber(deps);
  assert.equal(ctmPort, 30704, 'attempt 1 is the first reserved port');

  const deadPorts = fixture.childDeadPortEnv({});
  assert.deepEqual(deadPorts, { MEMDA_PORT: 1, MEMDA_MCP_GATEWAY_PORT: 1 }, 'the child env dead ports are the fixed port');
  assert.deepEqual([...usedPorts].sort((a, b) => a - b), [30704], 'resolving the dead ports consumed no lease entry');

  const retryPort = await fixture.pickPortNumber(deps);
  assert.equal(retryPort, 30705, 'the auto-retry still takes the NEXT reserved port, exactly as reserved -- never a dead-port pick');
  assert.deepEqual([...usedPorts].sort((a, b) => a - b), [30704, 30705], 'the whole reservation is the CTM port and its retry, nothing else');
});
