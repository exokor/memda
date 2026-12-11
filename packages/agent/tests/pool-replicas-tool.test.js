'use strict';

// The `memda_pool_replicas` MCP tool.
//
// The tool's one leg is stubbed here (the module takes its collaborator injected; lib/ may not
// require the rest of memda), so every assertion is about THIS module's own contract: which body it
// asks CTM for, how it renders the times, and how `machine` filters.
//
// Acceptance criteria map to named tests:
//   listing → 'an offline box is still listed with its five DBs, each carrying the last pass outcome'
//   times → 'each row carries ISO-in-Pacific text AND the raw integer ms'
//   `machine` → 'the `machine` argument filters by box name or box_uuid'
//
// Fixtures are synthetic: fake uuids (aaaaaaaa-…), ids like ctm-test-laptop-v1, names like test-box-a.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const replicas = require('../lib/pool-replicas-mcp-tools');

const MODULE_PATH = path.resolve(__dirname, '..', 'lib', 'pool-replicas-mcp-tools.js');
const TOOL_NAME = 'memda_pool_replicas';
const BOX_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const BOX_B = 'bbbbbbbb-2222-4222-8222-222222222222';
const NOW = 1763769600000; // 2025-11-22T00:00:00Z (= Fri Nov 21, 4:00 PM PT)

/** One row as lib/api/pool-replicas.js returns it (the route's raw shape). */
function routeRow(overrides = {}) {
  return {
    box_uuid: BOX_A, box_name: 'test-box-a', db_name: 'core.db',
    db_uuid: 'dddddddd-0000-4000-8000-000000000001', generation: 1,
    as_of_ms: NOW - 6 * 60 * 1000, applied_at_ms: NOW - 6 * 60 * 1000 + 5,
    age_ms: 6 * 60 * 1000, outcome: 'applied', error_code: '',
    pages_sent: 3, bytes_sent: 4096, page_count: 12, page_size: 4096,
    file_present: true, file_bytes: 49152,
    ...overrides,
  };
}

/** A stub deps bag; `calls` records what the CTM read was handed. */
function stubDeps(fetchReplicas) {
  const calls = [];
  return {
    calls,
    deps: { fetchReplicas: async (opts) => { calls.push(opts); return typeof fetchReplicas === 'function' ? fetchReplicas(opts) : fetchReplicas; } },
  };
}

test('declares exactly one read-only tool, closed to everything but `machine`', () => {
  assert.equal(replicas.TOOLS.length, 1);
  const tool = replicas.TOOLS[0];
  assert.equal(tool.name, TOOL_NAME);
  assert.equal(tool.inputSchema.type, 'object');
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ['machine']);
  assert.equal(tool.inputSchema.properties.machine.type, 'string');
  assert.deepEqual(replicas.ANNOTATIONS[TOOL_NAME], { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  assert.equal(replicas.OUTPUT_SCHEMAS[TOOL_NAME].type, 'object');
  assert.equal(replicas.OUTPUT_SCHEMAS[TOOL_NAME].additionalProperties, true, 'the envelope is additive');
  assert.deepEqual(Object.keys(replicas).sort(),
    ['ANNOTATIONS', 'DEFAULT_TIMEOUT_MS', 'OUTPUT_SCHEMAS', 'TOOLS', 'TOOL_NAME', 'execute', 'matchesMachine', 'pacificText', 'projectRow'].sort());
});

test('the description answers the freshness question and names the missing-db red line', () => {
  const description = replicas.TOOLS[0].description;
  assert.match(description, /how fresh is each box/);
  assert.match(description, /as_of/);
  assert.match(description, /missing/);
  assert.match(description, /Read-only/);
});

test('the module requires nothing (dependency-ladder purity — the CTM read is injected)', () => {
  const source = fs.readFileSync(MODULE_PATH, 'utf8');
  assert.equal(/\brequire\s*\(/.test(source), false, 'lib/pool-replicas-mcp-tools.js must require nothing');
});

test('an offline box is still listed with its five DBs, each carrying the last pass outcome', async () => {
  const body = { replicas: [
    routeRow({ db_name: 'core.db', outcome: 'applied' }),
    routeRow({ db_name: 'task-manager.db', outcome: 'unchanged' }),
    routeRow({ db_name: 'memda-brain.db', outcome: 'refused', error_code: 'hash_mismatch' }),
    routeRow({ db_name: 'usage.db', outcome: 'failed', error_code: 'disk_floor' }),
    routeRow({ db_name: 'telemetry.db', outcome: 'applied' }),
  ] };
  const { deps, calls } = stubDeps(body);
  const result = await replicas.execute(TOOL_NAME, {}, {}, deps);
  assert.equal(result.ok, true);
  assert.equal(result.replicas.length, 5, 'all five DBs are listed while the box is offline');
  assert.deepEqual(result.replicas.map((r) => r.db_name),
    ['core.db', 'task-manager.db', 'memda-brain.db', 'usage.db', 'telemetry.db']);
  assert.equal(result.replicas.find((r) => r.db_name === 'memda-brain.db').outcome, 'refused');
  assert.equal(result.replicas.find((r) => r.db_name === 'memda-brain.db').error_code, 'hash_mismatch');
  assert.equal(result.replicas.find((r) => r.db_name === 'usage.db').outcome, 'failed');
  assert.equal(calls.length, 1, 'one CTM read');
  assert.deepEqual(calls[0], { machine: '', timeoutMs: replicas.DEFAULT_TIMEOUT_MS });
});

test('each row carries ISO-in-Pacific text AND the raw integer ms', async () => {
  const { deps } = stubDeps({ replicas: [routeRow()] });
  const result = await replicas.execute(TOOL_NAME, {}, {}, deps);
  const row = result.replicas[0];
  // Raw integer ms, unchanged from the route.
  assert.equal(row.as_of_ms, NOW - 6 * 60 * 1000);
  assert.equal(row.applied_at_ms, NOW - 6 * 60 * 1000 + 5);
  assert.equal(row.age_ms, 6 * 60 * 1000);
  for (const key of ['as_of_ms', 'applied_at_ms', 'age_ms']) assert.ok(Number.isInteger(row[key]), `${key} is an integer`);
  // Pacific wall-clock text, beside the ms (the repo's existing formatter shape).
  assert.equal(row.as_of, 'Fri, Nov 21, 3:54 PM');
  assert.equal(row.applied_at, 'Fri, Nov 21, 3:54 PM');
  assert.equal(replicas.pacificText(NOW), 'Fri, Nov 21, 4:00 PM');
  // Commas and a meridiem — a real format, not a bare number.
  assert.match(row.as_of, /^[A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} [AP]M$/);
});

test('a missing timestamp renders as null text, never the number 0 or an epoch', async () => {
  const { deps } = stubDeps({ replicas: [routeRow({ db_name: 'telemetry.db', as_of_ms: null, applied_at_ms: null, age_ms: null, outcome: 'missing' })] });
  const result = await replicas.execute(TOOL_NAME, {}, {}, deps);
  const row = result.replicas[0];
  assert.equal(row.as_of_ms, null);
  assert.equal(row.as_of, null);
  assert.equal(row.applied_at, null);
  assert.equal(row.age_ms, null);
  assert.equal(replicas.pacificText(0), null);
  assert.equal(replicas.pacificText(null), null);
  assert.equal(replicas.pacificText('nope'), null);
});

test('the `machine` argument filters by box name or box_uuid', async () => {
  const body = { replicas: [
    routeRow({ box_uuid: BOX_A, box_name: 'test-box-a', db_name: 'core.db' }),
    routeRow({ box_uuid: BOX_B, box_name: 'test-box-b', db_name: 'core.db' }),
  ] };
  const byName = await replicas.execute(TOOL_NAME, { machine: 'test-box-b' }, {}, stubDeps(body).deps);
  assert.deepEqual(byName.replicas.map((r) => r.box_uuid), [BOX_B]);
  const byUuid = await replicas.execute(TOOL_NAME, { machine: BOX_A }, {}, stubDeps(body).deps);
  assert.deepEqual(byUuid.replicas.map((r) => r.box_name), ['test-box-a']);
  const noMatch = await replicas.execute(TOOL_NAME, { machine: 'nope' }, {}, stubDeps(body).deps);
  assert.deepEqual(noMatch.replicas, []);
  // The filter is also forwarded to CTM; today's route ignores it, so the tool's own filter above is what narrows.
  const { deps, calls } = stubDeps(body);
  await replicas.execute(TOOL_NAME, { machine: 'test-box-a' }, {}, deps);
  assert.equal(calls[0].machine, 'test-box-a');
});

test('CTM unreachable is a typed error result, never a guess', async () => {
  const none = await replicas.execute(TOOL_NAME, {}, {}, stubDeps(null).deps);
  assert.deepEqual(none, {
    ok: false,
    error: { code: 'ctm_unreachable', message: 'ctm_api_unavailable: CTM base URL not resolvable or the route did not answer' },
  });
  // A client that throws is the same typed refusal.
  const thrown = await replicas.execute(TOOL_NAME, {}, {}, { fetchReplicas: async () => { throw new Error('fetch failed'); } });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.error.code, 'ctm_unreachable');
  // No client configured at all.
  assert.equal((await replicas.execute(TOOL_NAME, {}, {}, null)).error.code, 'ctm_unreachable');
  // A CTM that answered a fault carries ITS code.
  const faulted = await replicas.execute(TOOL_NAME, {}, {}, stubDeps({ error: 'replica_read_failed' }).deps);
  assert.equal(faulted.error.code, 'replica_read_failed');
});

// The tool's real local leg: `hub-bridge-client.fetchPoolReplicas`. It owns the null-on-unreachable
// contract — the tool then answers the typed ctm_unreachable above, so this proves the
// client never turns "CTM is not there" into a throw, a hang, or an invented list. Exercised against
// the REAL client (no stub): the disabled-API env short-circuits, and a dead loopback port hits the
// fetch rejection + catch. Both are hermetic — no port 3456/3457/3458, no running CTM.
test('hub-bridge-client.fetchPoolReplicas resolves null when CTM is unreachable (never throws)', async () => {
  const hubBridge = require('../memory/hub-bridge-client');

  // (a) The API is switched off: resolveApiBaseUrl answers '' and the read returns null before any I/O.
  assert.equal(await hubBridge.fetchPoolReplicas({ machine: 'test-box-a', env: { MEMDA_CTM_API: '0' } }), null);

  // (b) A dead loopback port: the fetch rejects, the catch answers null — same typed refusal, no throw.
  const dead = await hubBridge.fetchPoolReplicas({
    machine: 'test-box-a',
    env: { CTM_BASE_URL: 'http://127.0.0.1:1' },
    timeoutMs: 250,
  });
  assert.equal(dead, null);

  // The null the client returns is exactly what the tool turns into its typed ctm_unreachable result.
  const result = await replicas.execute(TOOL_NAME, {}, {}, { fetchReplicas: () => hubBridge.fetchPoolReplicas({ machine: '', env: { MEMDA_CTM_API: '0' } }) });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'ctm_unreachable');
});

test('the pure helpers tolerate malformed rows', () => {
  assert.equal(replicas.matchesMachine({}, ''), true);
  assert.equal(replicas.matchesMachine({ box_name: 'a' }, 'a'), true);
  assert.equal(replicas.matchesMachine({ box_uuid: 'u' }, 'u'), true);
  assert.equal(replicas.matchesMachine({ box_name: 'a', box_uuid: 'u' }, 'b'), false);
  const row = replicas.projectRow({});
  assert.equal(row.box_uuid, '');
  assert.equal(row.generation, 0);
  assert.equal(row.file_present, false);
  assert.equal(row.file_bytes, 0);
});
