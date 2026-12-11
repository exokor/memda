'use strict';

// The `memda_owner_presence` MCP tool.
//
// The tool's output EQUALS the CTM `GET /api/owner-presence` body, plus the standard Memda
// coverage gap list — one `machine_stale` per `coverage.stale` id, one `machine_never_heard` per
// `coverage.neverHeard` id and one `machine_replaced` per `coverage.replaced` id. Every
// gap sentence names a machine by LABEL and keeps the id in the route's data fields.
// The two legs are stubbed here (the module takes its collaborators
// injected; lib/ may not require the rest of memda), so every assertion is about THIS module's own
// contract: which leg it calls, with which arguments, and what it hands back.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { looksLikeMachineId } = require('@memda/shared/machine-owner-label');

const presence = require('../lib/owner-presence-mcp-tools');

const MODULE_PATH = path.resolve(__dirname, '..', 'lib', 'owner-presence-mcp-tools.js');
const TOOL_NAME = 'memda_owner_presence';

/** A route body as `packages/ctm/lib/api/owner-presence.js#buildBody` answers it. */
function routeBody(overrides = {}) {
  const self = { instanceId: 'laptop-a', displayName: 'Laptop A' };
  const surface = {
    machine: { instanceId: 'laptop-a', displayName: 'Laptop A' },
    surface: { surfaceId: 'term-1', kind: 'terminal', door: 'claude-code', viewMachine: null },
    state: 'active',
    inputAgeMs: 1200,
    confidence: 'local',
    heardAgeMs: 0,
  };
  return {
    ok: true,
    at: 1763769600000,
    self,
    active: surface,
    surfaces: [surface],
    machines: [
      { instanceId: 'laptop-a', displayName: 'Laptop A', lastOwnerInputAgeMs: 1200, confidence: 'local', heardAgeMs: 0, hops: 1 },
    ],
    coverage: { heard: ['laptop-a'], stale: [], neverHeard: [] },
    summary: 'The owner is on Laptop A, terminal, 1s ago.',
    observedBy: self,
    ...overrides,
  };
}

/** One stub deps bag; `calls` records what each leg was handed, in order. */
function stubDeps({ local, remote } = {}) {
  const calls = { local: [], remote: [] };
  return {
    calls,
    deps: {
      fetchLocal: async (opts) => { calls.local.push(opts); return typeof local === 'function' ? local(opts) : local; },
      readRemote: async (opts) => { calls.remote.push(opts); return typeof remote === 'function' ? remote(opts) : remote; },
    },
  };
}

test('declares exactly one read-only tool, closed to everything but `machine`', () => {
  assert.equal(presence.TOOLS.length, 1);
  const tool = presence.TOOLS[0];
  assert.equal(tool.name, TOOL_NAME);
  assert.equal(tool.inputSchema.type, 'object');
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ['machine']);
  assert.equal(tool.inputSchema.properties.machine.type, 'string');
  assert.equal('parent_agent_session_id' in tool.inputSchema.properties, false, 'the injected caller identity is never an argument');
  assert.deepEqual(presence.ANNOTATIONS[TOOL_NAME], { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  assert.equal(presence.OUTPUT_SCHEMAS[TOOL_NAME].type, 'object');
  assert.equal(presence.OUTPUT_SCHEMAS[TOOL_NAME].additionalProperties, true, 'the envelope is additive');
  assert.deepEqual(Object.keys(presence).sort(), ['ANNOTATIONS', 'NEVER_HEARD_GAP_CODE', 'OUTPUT_SCHEMAS', 'REPLACED_GAP_CODE', 'STALE_GAP_CODE', 'TOOLS', 'TOOL_NAME', 'callerSessionIdOf', 'execute', 'heardNothing', 'presenceGaps', 'withGaps'].sort());
});

test('the description answers the presence question and states the advisory + summary', () => {
  const description = presence.TOOLS[0].description;
  assert.match(description, /which machine and surface is the owner using right now/);
  assert.match(description, /ADVISORY/);
  assert.match(description, /never block/);
  assert.match(description, /summary/);
});

test('the module requires nothing (dependency-ladder purity — both legs are injected)', () => {
  const source = fs.readFileSync(MODULE_PATH, 'utf8');
  assert.equal(/\brequire\s*\(/.test(source), false, 'lib/owner-presence-mcp-tools.js must require nothing');
});

test('with no `machine` the local body is returned verbatim plus its coverage gaps', async () => {
  const body = routeBody({ coverage: { heard: ['laptop-a'], stale: [], neverHeard: [] } });
  const { deps, calls } = stubDeps({ local: body, remote: null });
  const result = await presence.execute(TOOL_NAME, {}, { parentAgentSessionId: 'sess-1' }, deps);
  assert.deepEqual(result, { ...body, coverage: { heard: ['laptop-a'], stale: [], neverHeard: [], gaps: [] } });
  assert.equal(calls.local.length, 1, 'the local CTM read is the leg that ran');
  assert.equal(calls.remote.length, 0, 'a view that heard something never falls through to the relay');
  for (const key of Object.keys(body)) {
    if (key === 'coverage') continue; // asserted above: the route coverage fields + the gap list
    assert.deepEqual(result[key], body[key], `${key} is the route body verbatim`);
  }
});

test('one machine_stale gap per coverage.stale id and one machine_never_heard per neverHeard id', async () => {
  // The gap SENTENCE names the machine; the id stays in `coverage.stale` /
  // `coverage.neverHeard` (ids live in data fields, never in owner-facing text). `desk-b` has a
  // row here (the production shape), `desk-c` / `laptop-d` do not (the fallback word).
  const body = routeBody({
    machines: [
      { instanceId: 'laptop-a', displayName: 'Laptop A', lastOwnerInputAgeMs: 1200, confidence: 'local', heardAgeMs: 0, hops: 1 },
      { instanceId: 'desk-b', displayName: 'Desk B', lastOwnerInputAgeMs: null, confidence: 'stale', heardAgeMs: 900000, hops: 2 },
    ],
    coverage: { heard: ['laptop-a'], stale: ['desk-b'], neverHeard: ['desk-c', 'laptop-d'] },
  });
  const { deps } = stubDeps({ local: body });
  const result = await presence.execute(TOOL_NAME, {}, {}, deps);
  assert.deepEqual(result.coverage.stale, ['desk-b'], 'the route coverage fields survive');
  assert.deepEqual(result.coverage.neverHeard, ['desk-c', 'laptop-d']);
  assert.deepEqual(result.coverage.gaps, [
    { code: 'machine_stale', detail: 'machine "Desk B" last reported presence older than the freshness window; its rows may be out of date.', next: null },
    { code: 'machine_never_heard', detail: 'another machine is in this machine\'s registry but no presence has ever been heard from it.', next: null },
    { code: 'machine_never_heard', detail: 'another machine is in this machine\'s registry but no presence has ever been heard from it.', next: null },
  ]);
  for (const gap of result.coverage.gaps) {
    assert.equal(/ctm-|MCowBQYD|desk-b|desk-c|laptop-d/.test(gap.detail), false, `no id is quoted in "${gap.detail}"`);
  }
  assert.equal(presence.STALE_GAP_CODE, 'machine_stale');
  assert.equal(presence.NEVER_HEARD_GAP_CODE, 'machine_never_heard');
  assert.equal(presence.REPLACED_GAP_CODE, 'machine_replaced');
  // The gap codes are TOOL-LOCAL: they must not have been merged into the frozen linked-source enum.
  const { GAP_CODES } = require('../lib/linked-coverage');
  for (const code of [presence.STALE_GAP_CODE, presence.NEVER_HEARD_GAP_CODE]) assert.ok(!GAP_CODES.includes(code), `${code} is not a linked-source gap code`);
});

test('a view that heard nothing asks the relay and answers ITS body (observedBy names the view)', async () => {
  const silent = routeBody({
    active: null,
    surfaces: [],
    machines: [{ instanceId: 'laptop-a', displayName: 'Laptop A', lastOwnerInputAgeMs: null, confidence: 'local', heardAgeMs: 0, hops: 1 }],
    coverage: { heard: ['laptop-a'], stale: [], neverHeard: [] },
    summary: 'No owner input recorded on this machine.',
  });
  const hubBody = routeBody({
    active: null,
    surfaces: [],
    self: { instanceId: 'hub-1', displayName: 'Hub One' },
    observedBy: { instanceId: 'hub-1', displayName: 'Hub One' },
    coverage: { heard: ['hub-1'], stale: ['desk-b'], neverHeard: [] },
    summary: 'The owner is idle across the pool.',
  });
  const { deps, calls } = stubDeps({ local: silent, remote: { ok: true, result: hubBody } });
  const result = await presence.execute(TOOL_NAME, {}, { ctmSessionId: 'sess-7' }, deps);
  assert.equal(calls.local.length, 1);
  assert.equal(calls.remote.length, 1, 'the hub was asked');
  assert.deepEqual(calls.remote[0], { callerSessionId: 'sess-7', machine: undefined }, 'the hub ask names no machine and carries the caller identity');
  assert.deepEqual(result.observedBy, { instanceId: 'hub-1', displayName: 'Hub One' }, 'the answer is the hub\'s view');
  assert.equal(result.summary, hubBody.summary);
  assert.deepEqual(result.coverage.gaps.map((gap) => gap.code), ['machine_stale']);
});

test('a local view that heard an owner input never falls through to the relay', async () => {
  // `machines` carries another member (a remote origin) but no surface: something WAS heard.
  const body = routeBody({ active: null, surfaces: [], machines: [
    { instanceId: 'laptop-a', displayName: 'Laptop A', lastOwnerInputAgeMs: null, confidence: 'local', heardAgeMs: 0, hops: 1 },
    { instanceId: 'desk-b', displayName: 'Desk B', lastOwnerInputAgeMs: 5000, confidence: 'fresh', heardAgeMs: 500, hops: 2 },
  ] });
  const { deps, calls } = stubDeps({ local: body, remote: { ok: false, error: { code: 'hub_unreachable', message: 'must not be reached' } } });
  const result = await presence.execute(TOOL_NAME, {}, {}, deps);
  assert.equal(calls.remote.length, 0);
  assert.equal(result.ok, true);
  assert.equal(result.machines.length, 2);
});

test('the `machine` argument routes to the relay and returns that member\'s body', async () => {
  const memberBody = routeBody({ self: { instanceId: 'desk-b', displayName: 'Desk B' }, observedBy: { instanceId: 'laptop-a', displayName: 'Laptop A' } });
  const { deps, calls } = stubDeps({ local: null, remote: { ok: true, result: memberBody } });
  const result = await presence.execute(TOOL_NAME, { machine: 'desk-b', parent_agent_session_id: 'sess-3' }, {}, deps);
  assert.equal(calls.local.length, 0, 'a named machine never reads this machine\'s own view');
  assert.deepEqual(calls.remote, [{ callerSessionId: 'sess-3', machine: 'desk-b' }]);
  assert.equal(result.self.instanceId, 'desk-b');
  assert.deepEqual(result.observedBy, { instanceId: 'laptop-a', displayName: 'Laptop A' }, 'observedBy names whose view it is');
  assert.deepEqual(result.coverage.gaps, []);
});

test('CTM unreachable is a typed error result, never a guess', async () => {
  const local = stubDeps({ local: null });
  assert.deepEqual(await presence.execute(TOOL_NAME, {}, {}, local.deps), {
    ok: false,
    error: { code: 'ctm_unreachable', message: 'ctm_api_unavailable: CTM base URL not resolvable or the route did not answer' },
  });
  // A client that throws is the same typed refusal.
  const thrower = { fetchLocal: async () => { throw new Error('fetch failed'); }, readRemote: async () => ({ ok: true, result: {} }) };
  const thrown = await presence.execute(TOOL_NAME, {}, {}, thrower);
  assert.equal(thrown.ok, false);
  assert.equal(thrown.error.code, 'ctm_unreachable');
  // A CTM that answered a fault carries ITS code.
  const faulted = await presence.execute(TOOL_NAME, {}, {}, stubDeps({ local: { ok: false, error: 'presence_read_failed' } }).deps);
  assert.equal(faulted.error.code, 'presence_read_failed');
});

test('a relay refusal is a typed error result carrying CTM\'s own code', async () => {
  const denied = await presence.execute(TOOL_NAME, { machine: 'desk-b' }, { parentAgentSessionId: 'sess-1' },
    stubDeps({ remote: { ok: false, error: { code: 'hub_bridge_denied', message: 'hub_bridge_denied: not permitted' } } }).deps);
  assert.deepEqual(denied, { ok: false, error: { code: 'hub_bridge_denied', message: 'hub_bridge_denied: not permitted' } });

  const throwing = await presence.execute(TOOL_NAME, { machine: 'desk-b' }, { parentAgentSessionId: 'sess-1' },
    { readRemote: async () => { throw new Error('socket hang up'); } });
  assert.equal(throwing.error.code, 'hub_unreachable');

  const shortBody = await presence.execute(TOOL_NAME, { machine: 'desk-b' }, { parentAgentSessionId: 'sess-1' },
    stubDeps({ remote: { ok: true, result: null } }).deps);
  assert.equal(shortBody.error.code, 'hub_unreachable');
});

test('a relay with no caller session names the refusal instead of paying the round trip', async () => {
  const { deps, calls } = stubDeps({ remote: { ok: true, result: routeBody() } });
  const result = await presence.execute(TOOL_NAME, { machine: 'desk-b' }, {}, deps);
  assert.equal(calls.remote.length, 0);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'caller_unresolved');
});

test('the flag-off body is returned verbatim (no coverage is invented for a view that does not exist)', async () => {
  const disabled = { ok: true, disabled: true, active: null, surfaces: [], machines: [], summary: 'Owner presence is off on this machine.' };
  const { deps, calls } = stubDeps({ local: disabled, remote: { ok: false, error: { code: 'hub_unreachable', message: 'no' } } });
  const result = await presence.execute(TOOL_NAME, {}, {}, deps);
  assert.deepEqual(result, disabled);
  assert.equal('coverage' in result, false);
  assert.equal(calls.remote.length, 0, 'a machine with the flag off does not relay');
});

test('the pure helpers: presenceGaps tolerates a body with no coverage and heardNothing reads self + input age', () => {
  assert.deepEqual(presence.presenceGaps({}), []);
  assert.deepEqual(presence.presenceGaps(undefined), []);
  assert.deepEqual(presence.presenceGaps({ coverage: { stale: ['desk-b'], neverHeard: 'nope' } }).map((gap) => gap.code), ['machine_stale']);
  const self = { instanceId: 'laptop-a' };
  assert.equal(presence.heardNothing({ self, surfaces: [], machines: [{ instanceId: 'laptop-a', lastOwnerInputAgeMs: null }] }), true);
  assert.equal(presence.heardNothing({ self, surfaces: [], machines: [] }), true, 'no rows at all is nothing heard');
  assert.equal(presence.heardNothing({ self, surfaces: [], machines: [{ instanceId: 'laptop-a', lastOwnerInputAgeMs: 10 }] }), false);
  assert.equal(presence.heardNothing({ self, surfaces: [], machines: [{ instanceId: 'desk-b', lastOwnerInputAgeMs: null }] }), false);
  assert.equal(presence.heardNothing({ self, surfaces: [{}], machines: [{ instanceId: 'laptop-a', lastOwnerInputAgeMs: null }] }), false);
  assert.equal(presence.callerSessionIdOf({}, { parentAgentSessionId: 'sess-ctx' }), 'sess-ctx');
  assert.equal(presence.callerSessionIdOf({ parent_agent_session_id: 'sess-arg' }, { parentAgentSessionId: 'sess-ctx' }), 'sess-arg');
  assert.equal(presence.callerSessionIdOf({}, {}), '');
});

test('each coverage.replaced id yields one machine_replaced gap naming the machine it now answers as by LABEL', async () => {
  // Every `detail` is owner-facing prose, so it names machines by LABEL (`labelsOf`);
  // the two ids ride the route's own data fields. `box-old`/`box-new` have rows here (the production
  // shape, as in the case above); `box-silent` and `box-older` do not (the fixed word).
  const body = routeBody({
    machines: [
      { instanceId: 'laptop-a', displayName: 'Laptop A', lastOwnerInputAgeMs: 1200, confidence: 'local', heardAgeMs: 0, hops: 1 },
      { instanceId: 'box-new', displayName: 'Box New', lastOwnerInputAgeMs: null, confidence: 'remote', heardAgeMs: 30000, hops: 2 },
      { instanceId: 'box-old', displayName: 'Box Old', lastOwnerInputAgeMs: null, confidence: 'stale', heardAgeMs: 900000, hops: 2 },
    ],
    coverage: {
      heard: ['laptop-a', 'box-new'], stale: [], neverHeard: ['box-silent'],
      replaced: ['box-old', 'box-older'],
      replacedDetail: [
        { instanceId: 'box-old', observedInstanceId: 'box-new' },
        { instanceId: 'box-older', observedInstanceId: '' },
      ],
    },
  });
  const { deps } = stubDeps({ local: body });
  const result = await presence.execute(TOOL_NAME, {}, {}, deps);
  assert.deepEqual(result.coverage.replaced, ['box-old', 'box-older'], 'the route coverage fields survive');
  assert.deepEqual(result.coverage.replacedDetail, [
    { instanceId: 'box-old', observedInstanceId: 'box-new' },
    { instanceId: 'box-older', observedInstanceId: '' },
  ], 'the ids a caller resolves the successor by survive too');
  assert.deepEqual(result.coverage.gaps, [
    { code: 'machine_never_heard', detail: 'another machine is in this machine\'s registry but no presence has ever been heard from it.', next: null },
    { code: 'machine_replaced', detail: 'machine "Box Old" changed identity; it now answers as "Box New"; its registry row is stale.', next: null },
    { code: 'machine_replaced', detail: 'another machine changed identity; its registry row is stale and the new name is not yet known.', next: null },
  ]);
  // No id is quoted in a sentence. (The fixture ids are short names rather than id-shaped, so the
  // exact-string check is the precise one; `looksLikeMachineId` keeps the shape rule pinned too.)
  for (const gap of result.coverage.gaps) {
    assert.equal(looksLikeMachineId(gap.detail), false, `no id-shaped label in "${gap.detail}"`);
    assert.equal(/ctm-|MCowBQYD|box-old|box-older|box-silent|box-new/.test(gap.detail), false, `no fixture id is quoted in "${gap.detail}"`);
  }
  assert.equal(presence.REPLACED_GAP_CODE, 'machine_replaced');
  // The gap code is TOOL-LOCAL: it must not have been merged into the frozen linked-source enum.
  const { GAP_CODES } = require('../lib/linked-coverage');
  assert.ok(!GAP_CODES.includes(presence.REPLACED_GAP_CODE), 'machine_replaced is not a linked-source gap code');
  // A body with no `replaced` (or no `replacedDetail`) is unchanged — one gap per replaced id only.
  assert.deepEqual(presence.presenceGaps({ coverage: { replaced: ['box-old'] } }).map((g) => g.code), ['machine_replaced']);
});
