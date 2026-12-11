'use strict';

// The convergence
// verifier, driven against a FAKE hub Memda and a FAKE member fetch. No server is spawned, no
// port is bound, no real brain is touched: the digests here are the smallest objects the comparison
// reads (a 256-slot bucket array), so the real-trio run stays the integration proof while these
// pin the comparison semantics.
//
// process.env is never read or written. The verifier takes its registry/machines/credentials
// as deps, so a unit test needs none of them.

const test = require('node:test');
const assert = require('node:assert/strict');
const { STORAGE_BRAND, STORAGE_BRAND_HEADER } = require('@memda/shared/storage-brand');

const {
  verifyMemorySync,
  compareDigests,
  vectorLag,
  formatReport,
  exitCodeFor,
} = require('../lib/memory-sync-verify');

const TABLES = ['memories', 'knowledge', 'entities', 'people'];
const ZERO_XOR = '0000000000000000';

// A digest object shaped exactly like packages/agent/brain/brain-sync-v2.js `digest` emits: 256 buckets
// `{ b, count, xor }` (all 256 present), plus the table's live row count. `spec` overrides
// individual buckets: [{ b, count, xor }].
function digest(table, spec = []) {
  const buckets = [];
  for (let b = 0; b < 256; b += 1) buckets.push({ b, count: 0, xor: ZERO_XOR });
  let count = 0;
  for (const entry of spec) {
    buckets[entry.b] = { b: entry.b, count: entry.count, xor: entry.xor || ZERO_XOR };
    count += entry.count;
  }
  return { ok: true, table, count, buckets };
}

// The hub's four-table digest set. `overrides` lets a test move one table without restating all.
function digestsFor(overrides = {}) {
  return {
    memories: digest('memories', [{ b: 1, count: 2, xor: 'aaaaaaaaaaaaaaaa' }, { b: 200, count: 1, xor: 'bbbbbbbbbbbbbbbb' }]),
    knowledge: digest('knowledge', [{ b: 3, count: 4, xor: 'cccccccccccccccc' }]),
    entities: digest('entities', []),
    people: digest('people', []),
    ...overrides,
  };
}

// The hub's local Memda (lib/memda-client shape: requestJson(pathname, opts) -> { status, json }).
function makeMemda({ instanceId = 'hub-1', vector = {}, digests = digestsFor(), digestFailures = [] } = {}) {
  const calls = [];
  return {
    calls,
    requestJson: async (pathname) => {
      calls.push(pathname);
      const url = new URL(pathname, 'http://127.0.0.1');
      if (url.pathname === '/api/memda/sync/v2/vector') {
        return { status: 200, json: { instanceId, vector, clockSeedDone: true } };
      }
      if (url.pathname === '/api/memda/sync/v2/digest') {
        const table = url.searchParams.get('table');
        if (digestFailures.includes(table)) return { status: 500, json: { ok: false, error: 'boom' } };
        if (!digests[table]) return { status: 400, json: { ok: false, error: 'unknown_table' } };
        return { status: 200, json: digests[table] };
      }
      return { status: 404, json: null };
    },
  };
}

// A member CTM stamps its storage brand on every sync reply (null = a build with no brand).
function jsonResponse(status, body, brand = STORAGE_BRAND) {
  return { status, headers: new Headers(brand ? { [STORAGE_BRAND_HEADER]: brand } : {}), async json() { return body; } };
}

// A fake member fetchImpl. `members` = { instanceId: { url, vector, digests, reachable } }; a member
// with reachable === false throws the way a refused TCP dial does (that is what fetch reports).
function makeFetch(members = {}) {
  const calls = [];
  const byHost = new Map();
  for (const [id, member] of Object.entries(members)) byHost.set(new URL(member.url).host, { id, ...member });
  return {
    calls,
    fetchImpl: async (url, options = {}) => {
      const parsed = new URL(url);
      calls.push({ url, pathname: parsed.pathname, table: parsed.searchParams.get('table'), headers: options.headers });
      const member = byHost.get(parsed.host);
      if (!member || member.reachable === false) {
        const refused = new Error('connect ECONNREFUSED');
        refused.code = 'ECONNREFUSED';
        throw refused;
      }
      const brand = member.brand === undefined ? STORAGE_BRAND : member.brand;
      if (parsed.pathname === '/api/sync/brain/v2/vector') {
        return jsonResponse(200, { instanceId: member.id, vector: member.vector || {}, clockSeedDone: true }, brand);
      }
      if (parsed.pathname === '/api/sync/brain/v2/digest') {
        const table = parsed.searchParams.get('table');
        if (!member.digests || !member.digests[table]) return jsonResponse(404, { ok: false, error: 'unknown_table' });
        return jsonResponse(200, member.digests[table]);
      }
      return jsonResponse(404, { ok: false });
    },
  };
}

// A stand-in CTM db: lib/machine-registry.js._rows() only needs `listMachineRows()`.
function makeDb(rows) {
  return { listMachineRows: () => rows };
}

function memberRow(instanceId, url, enabled = true) {
  return { instanceId, displayName: instanceId, url, urls: [url], enabled, health: 'reachable', lastSeenAt: Date.now() };
}

// ------------------------------------------------------------------------------------------------

test('(a) identical buckets on hub and 2 members -> allEqual true, exit code 0', async () => {
  const hub = makeMemda({ vector: { 'hub-1': 10 } });
  const { fetchImpl, calls } = makeFetch({
    m1: { url: 'http://m1.test:1', vector: { 'hub-1': 10 }, digests: digestsFor() },
    m2: { url: 'http://m2.test:1', vector: { 'hub-1': 10 }, digests: digestsFor() },
  });
  const result = await verifyMemorySync({
    db: makeDb([memberRow('m1', 'http://m1.test:1'), memberRow('m2', 'http://m2.test:1')]),
    fetchImpl,
    memda: hub,
    timeoutMs: 2000,
  });

  assert.equal(result.ok, true);
  assert.equal(result.allEqual, true);
  assert.equal(result.hub.instanceId, 'hub-1');
  assert.deepEqual(result.hub.counts, { memories: 3, knowledge: 4, entities: 0, people: 0 });
  assert.deepEqual(result.members.map((m) => m.instanceId), ['m1', 'm2']);
  for (const member of result.members) {
    assert.equal(member.reachable, true);
    assert.deepEqual(Object.keys(member.tables).sort(), [...TABLES].sort());
    for (const table of TABLES) {
      assert.equal(member.tables[table].equal, true, `${member.instanceId}/${table}`);
      assert.deepEqual(member.tables[table].mismatchedBuckets, []);
    }
  }
  assert.equal(exitCodeFor(result), 0);
  // Every dial carried the peer credential the builder produced (a default header blob here).
  assert.ok(calls.length >= 6, 'vector + one digest per member per table');
});

test('(b) one member differs in one bucket -> that table unequal, mismatchedBuckets=[b], allEqual false', async () => {
  const hub = makeMemda({ vector: { 'hub-1': 10 } });
  const differing = digestsFor();
  // Same counts, different xor at bucket 3 of knowledge and a count change at memories bucket 1.
  differing.knowledge = digest('knowledge', [{ b: 3, count: 4, xor: 'dddddddddddddddd' }]);
  differing.memories = digest('memories', [{ b: 1, count: 3, xor: 'aaaaaaaaaaaaaaaa' }, { b: 200, count: 1, xor: 'bbbbbbbbbbbbbbbb' }]);

  const { fetchImpl } = makeFetch({
    m1: { url: 'http://m1.test:1', vector: { 'hub-1': 10 }, digests: digestsFor() },
    m2: { url: 'http://m2.test:1', vector: { 'hub-1': 10 }, digests: differing },
  });
  const result = await verifyMemorySync({
    db: makeDb([memberRow('m1', 'http://m1.test:1'), memberRow('m2', 'http://m2.test:1')]),
    fetchImpl,
    memda: hub,
    timeoutMs: 2000,
  });

  assert.equal(result.allEqual, false);
  assert.equal(exitCodeFor(result), 1);
  const [m1, m2] = result.members;
  assert.equal(m1.tables.knowledge.equal, true);
  assert.equal(m2.tables.knowledge.equal, false);
  assert.deepEqual(m2.tables.knowledge.mismatchedBuckets, [3]);
  assert.equal(m2.tables.knowledge.hubCount, 4);
  assert.equal(m2.tables.knowledge.memberCount, 4);
  assert.equal(m2.tables.memories.equal, false);
  assert.deepEqual(m2.tables.memories.mismatchedBuckets, [1]);
  assert.equal(m2.tables.memories.hubCount, 3);
  assert.equal(m2.tables.memories.memberCount, 4);
  // The other member and the other tables are still compared and still green.
  assert.equal(m1.tables.memories.equal, true);
  assert.equal(m2.tables.entities.equal, true);
  assert.equal(m2.tables.people.equal, true);
});

test('(c) zero-count buckets with different xor strings are equal', () => {
  const hub = digest('entities', [{ b: 7, count: 0, xor: 'ffffffffffffffff' }]);
  const member = digest('entities', [{ b: 7, count: 0, xor: '1111111111111111' }]);
  const compared = compareDigests(hub, member);
  assert.equal(compared.equal, true);
  assert.deepEqual(compared.mismatchedBuckets, []);

  // …but a count change on a bucket that is empty on one side is a mismatch (0 != 1).
  const other = digest('entities', [{ b: 7, count: 1, xor: '1111111111111111' }]);
  assert.equal(compareDigests(hub, other).equal, false);
  assert.deepEqual(compareDigests(hub, other).mismatchedBuckets, [7]);
});

test('(d) unreachable member -> reachable false, allEqual false, others still compared', async () => {
  const hub = makeMemda({ vector: { 'hub-1': 10 } });
  const { fetchImpl } = makeFetch({
    m1: { url: 'http://m1.test:1', vector: { 'hub-1': 10 }, digests: digestsFor() },
    dead: { url: 'http://dead.test:1', reachable: false },
  });
  const result = await verifyMemorySync({
    db: makeDb([memberRow('m1', 'http://m1.test:1'), memberRow('dead', 'http://dead.test:1')]),
    fetchImpl,
    memda: hub,
    timeoutMs: 2000,
  });

  assert.equal(result.ok, true);
  assert.equal(result.allEqual, false);
  assert.equal(exitCodeFor(result), 1);
  const dead = result.members.find((m) => m.instanceId === 'dead');
  assert.equal(dead.reachable, false);
  assert.equal(dead.vector, null);
  assert.equal(dead.vectorLag, null);
  assert.match(dead.error, /ECONNREFUSED/);
  // The healthy member is still fully compared.
  const alive = result.members.find((m) => m.instanceId === 'm1');
  assert.equal(alive.reachable, true);
  assert.equal(alive.tables.memories.equal, true);
});

test('(e) vectorLag is the hub max_seq minus the member max_seq, per origin (incl. member-only)', async () => {
  const hub = makeMemda({ vector: { 'hub-1': 10, 'm1': 3 } });
  const { fetchImpl } = makeFetch({
    m1: { url: 'http://m1.test:1', vector: { 'hub-1': 7, 'm2': 2 }, digests: digestsFor() },
  });
  const result = await verifyMemorySync({
    db: makeDb([memberRow('m1', 'http://m1.test:1')]),
    fetchImpl,
    memda: hub,
    timeoutMs: 2000,
  });
  assert.deepEqual(result.members[0].vectorLag, { 'hub-1': 3, 'm1': 3, 'm2': -2 });

  // Pure helper: an origin neither side knows never appears; a level origin reads 0.
  assert.deepEqual(vectorLag({ a: 5 }, { a: 5 }), { a: 0 });
  assert.deepEqual(vectorLag({}, {}), {});
});

test('(f) the CLI formatter prints one row per member and the exit code follows allEqual', () => {
  const result = {
    ok: true,
    hub: { instanceId: 'hub-1', vector: { 'hub-1': 10 }, counts: {} },
    members: [
      { instanceId: 'm1', reachable: true, vector: {}, counts: {}, vectorLag: { 'hub-1': 0 }, tables: { memories: { equal: true, hubCount: 3, memberCount: 3, mismatchedBuckets: [] } } },
      { instanceId: 'm2', reachable: false, vector: null, counts: null, vectorLag: null, tables: {}, error: 'ECONNREFUSED' },
    ],
    allEqual: false,
  };
  const text = formatReport(result, { tables: ['memories'] });
  const lines = text.trimEnd().split('\n');
  const m1Rows = lines.filter((l) => l.startsWith('m1 '));
  const m2Rows = lines.filter((l) => l.startsWith('m2 '));
  assert.equal(m1Rows.length, 1, 'exactly one row for m1');
  assert.equal(m2Rows.length, 1, 'exactly one row for m2');
  assert.match(m1Rows[0], /reachable/);
  assert.match(m1Rows[0], /memories =3\/3/);
  assert.match(m2Rows[0], /unreachable/);
  assert.match(text, /allEqual: false/);
  assert.equal(exitCodeFor(result), 1);

  const green = { ...result, allEqual: true };
  assert.match(formatReport(green, { tables: ['memories'] }), /allEqual: true/);
  assert.equal(exitCodeFor(green), 0);
  // A missing/failed run is never a pass.
  assert.equal(exitCodeFor(null), 1);
  assert.equal(exitCodeFor({ ok: false, allEqual: true }), 1);
});

test('compare semantics: bucket count equality is authoritative; malformed arrays read as empty', () => {
  const hub = digest('memories', [{ b: 0, count: 2, xor: '0101010101010101' }]);
  assert.equal(compareDigests(hub, digest('memories', [{ b: 0, count: 2, xor: '0101010101010101' }])).equal, true);
  assert.equal(compareDigests(hub, digest('memories', [{ b: 0, count: 2, xor: '0202020202020202' }])).equal, false);
  // A digest with no buckets array at all compares as all-empty (0/0), so it matches another empty one.
  assert.equal(compareDigests(hub, { count: 0 }).equal, false);
  assert.equal(compareDigests({ count: 0 }, { count: 0 }).equal, true);
});

test('the hub leg is fatal: an unreadable hub digest fails the whole check', async () => {
  const hub = makeMemda({ digests: digestsFor(), digestFailures: ['knowledge'] });
  const { fetchImpl } = makeFetch({ m1: { url: 'http://m1.test:1', vector: {}, digests: digestsFor() } });
  const result = await verifyMemorySync({
    db: makeDb([memberRow('m1', 'http://m1.test:1')]),
    fetchImpl,
    memda: hub,
    timeoutMs: 2000,
  });
  assert.equal(result.ok, false);
  assert.equal(result.allEqual, false);
  assert.equal(result.members.length, 0);
  assert.match(result.error, /hub_digest_knowledge/);
  assert.equal(exitCodeFor(result), 1);
});

test('only enabled registry rows are checked', async () => {
  const hub = makeMemda({ vector: {} });
  const { fetchImpl, calls } = makeFetch({ m1: { url: 'http://m1.test:1', vector: {}, digests: digestsFor() } });
  const result = await verifyMemorySync({
    db: makeDb([memberRow('m1', 'http://m1.test:1'), memberRow('off', 'http://off.test:1', false)]),
    fetchImpl,
    memda: hub,
    timeoutMs: 2000,
  });
  assert.deepEqual(result.members.map((m) => m.instanceId), ['m1']);
  assert.ok(!calls.some((c) => c.url.includes('off.test')), 'a disabled row is never dialled');
});

test('the bin CLI module exposes the pure formatter and exit-code helper', () => {
  const cli = require('../bin/memory-sync-verify');
  assert.equal(typeof cli.main, 'function');
  assert.equal(typeof cli.formatReport, 'function');
  assert.equal(typeof cli.exitCodeFor, 'function');
  assert.equal(cli.exitCodeFor({ ok: true, allEqual: true }), 0);
  assert.equal(cli.exitCodeFor({ ok: true, allEqual: false }), 1);
  // --tables parses a comma list; --help is a clean exit.
  assert.deepEqual(cli.parseArgs(['--tables', 'memories, entities', '--json']).tables, ['memories', 'entities']);
  assert.equal(cli.parseArgs(['--help']).help, true);
});

test('every member dial carries the storage brand; a member on another brand is reported, not compared', async () => {
  const hub = makeMemda({ vector: { 'hub-1': 1 } });
  const { fetchImpl, calls } = makeFetch({
    m1: { url: 'http://m1.test:1', vector: { 'hub-1': 1 }, digests: digestsFor() },
    m2: { url: 'http://m2.test:1', vector: { 'hub-1': 1 }, digests: digestsFor(), brand: 'otherbrand' },
    m3: { url: 'http://m3.test:1', vector: { 'hub-1': 1 }, digests: digestsFor(), brand: null },
  });
  const result = await verifyMemorySync({
    db: makeDb([memberRow('m1', 'http://m1.test:1'), memberRow('m2', 'http://m2.test:1'), memberRow('m3', 'http://m3.test:1')]),
    fetchImpl,
    memda: hub,
    timeoutMs: 2000,
  });
  assert.ok(calls.every((c) => c.headers[STORAGE_BRAND_HEADER] === STORAGE_BRAND), 'every dial names this node\'s brand');
  const byId = Object.fromEntries(result.members.map((m) => [m.instanceId, m]));
  assert.equal(byId.m1.reachable, true);
  assert.equal(byId.m2.reachable, false);
  assert.equal(byId.m2.error, 'storage_brand_mismatch');
  assert.deepEqual(byId.m2.brandMismatch, { mine: STORAGE_BRAND, theirs: 'otherbrand' });
  assert.deepEqual(byId.m3.brandMismatch, { mine: STORAGE_BRAND, theirs: null }, 'no brand is a mismatch, not a pass');
  assert.ok(!calls.some((c) => c.url.includes('m2.test') && c.pathname.endsWith('/digest')), 'a foreign-brand member is never digested');
  assert.equal(result.allEqual, false);
});

// ------------------------------------------------------------------------------------------------
// The TYPED POPULATION DATA POLICY (lib/population-data-policy.js). PURE unit cases: no
// server, no port, no clock, no env, no filesystem, no roster. Every assertion reads only the
// returned copy, so a case here can never pass by leaning on the environment it ran in.

const {
  HEADER_SCOPE,
  HEADER_ASSIGNMENT,
  SCOPES,
  DOMAINS,
  HISTORY_MODES,
  MAX_BATCH_ENTRIES,
  BUSINESS_STATUS,
  statusForCode,
  effectiveHistoryMode,
  classifyIncoming,
  inspectIncomingBatch,
} = require('../lib/population-data-policy');
const { validateAssignment, assignmentDigest } = require('../lib/population-contract');

// Ids are deliberately ones no registry in this repo has ever heard of: the policy reads the two
// roots the assignment names and the authenticated peer, and nothing else.
const POP_POOL = 'pool-alpha';
const POP_HUB_A = 'hub:alpha';
const POP_HUB_B = 'hub:bravo';
const POP_LEAF = 'box:charlie';
// A brain-side home claim: internal spaces are legal, surrounding whitespace never is.
const POP_BRAIN_HOME = 'brain home alpha';

function popAssignment(overrides = {}) {
  return { poolId: POP_POOL, authorityId: 'owner-pinned', revision: 4, coordinatorIds: [POP_HUB_A, POP_HUB_B], ...overrides };
}

function popAuth(peerInstanceId, authenticated = true) {
  return authenticated === true ? { authenticated: true, peerInstanceId } : { authenticated: false, principalId: 'owner-local' };
}

function popRole(overrides = {}) {
  return { configured: true, enabled: true, historyMode: 'on-demand', state: 'ready', ...overrides };
}

function popHome(assigneeInstanceId, revision = 2) {
  return { 'memory-home': { name: 'memory-home', assigneeInstanceId, revision, updatedAt: 0 } };
}

function popOwnOrigin(overrides = {}) {
  const merged = {
    assignment: popAssignment(),
    poolId: POP_POOL,
    selfInstanceId: POP_HUB_A,
    role: popRole(),
    responsibilities: popHome(POP_HUB_A),
    ctmAuth: popAuth(POP_LEAF),
    scope: 'own-origin',
    sourceAdmitted: true,
    domain: 'brain',
    ...overrides,
  };
  return popWithDigest(merged, overrides);
}

function popReplica(overrides = {}) {
  const merged = {
    assignment: popAssignment(),
    poolId: POP_POOL,
    selfInstanceId: POP_HUB_B,
    role: popRole(),
    responsibilities: popHome(POP_HUB_A),
    ctmAuth: popAuth(POP_HUB_A),
    scope: 'replica',
    primaryAcknowledged: true,
    domain: 'brain',
    ...overrides,
  };
  return popWithDigest(merged, overrides);
}

// Configured traffic must declare the exact assignment digest, so a fixture that does not name one
// gets this assignment's own digest. An explicitly supplied value (including `undefined`/`null`, for
// the missing-digest cases) is left alone, and an invalid assignment simply gets no digest — the
// assignment check refuses it first.
function popWithDigest(merged, overrides) {
  if (Object.prototype.hasOwnProperty.call(overrides, 'assignmentDigest')) return merged;
  try {
    return { ...merged, assignmentDigest: assignmentDigest(merged.assignment) };
  } catch {
    return { ...merged, assignmentDigest: null };
  }
}

function popRefusal(decision) {
  assert.equal(decision.ok, false, `expected a refusal, got ${JSON.stringify(decision)}`);
  assert.ok(Object.prototype.hasOwnProperty.call(BUSINESS_STATUS, decision.code), `${decision.code} is a closed code`);
  assert.equal(decision.status, statusForCode(decision.code));
  assert.equal(decision.mode, null);
  return decision.code;
}

function popBrainPage(origin, entries) {
  return { sourceInstanceId: origin, responseOriginInstanceId: origin, entries };
}

// The CALLER's gate. The validator is pure and has no hooks, so binding the origin, applying the
// page and sending the ACK are steps the caller takes only after an `ok: true` summary — which is
// exactly what a refusal must leave untouched.
function popGate() {
  const applied = [];
  return {
    applied,
    run: (decision, options) => {
      const summary = inspectIncomingBatch(decision, options);
      if (summary.ok === true) applied.push(summary);
      return summary;
    },
  };
}

test('the typed protocol vocabulary is closed and exported', () => {
  assert.equal(HEADER_SCOPE, 'X-CTM-Population-Scope');
  assert.equal(HEADER_ASSIGNMENT, 'X-CTM-Population-Assignment');
  assert.deepEqual([...SCOPES], ['own-origin', 'replica']);
  assert.deepEqual([...DOMAINS], ['brain', 'conversation', 'legacy']);
  assert.ok(HISTORY_MODES.includes('existing') && HISTORY_MODES.includes('offline'));
  assert.equal(MAX_BATCH_ENTRIES, 2000);
  assert.equal(statusForCode('population_setup_required'), 409);
  assert.equal(statusForCode('history_on_demand'), 409);
  assert.equal(statusForCode('memory_home_migration_required'), 409);
  assert.equal(statusForCode('population_origin_mismatch'), 409);
  assert.equal(statusForCode('population_peer_required'), 401);
  assert.equal(statusForCode('not_a_code'), 0);
});

test('a truly unconfigured receiver is the legacy path — no peer, no admission, no ACK', () => {
  const decision = classifyIncoming({ assignment: null, ctmAuth: { authenticated: false, principalId: 'owner' } });
  assert.equal(decision.ok, true);
  assert.equal(decision.mode, 'legacy');
  assert.equal(decision.code, null);
  assert.equal(decision.status, 200);
  assert.equal(decision.sourceInstanceId, '');
  // A typed scope header on an unconfigured box still makes no claim: the header is not authority.
  assert.equal(classifyIncoming({ assignment: undefined, scope: 'replica', domain: 'brain' }).mode, 'legacy');
});

test('a PRESENT invalid assignment is a named 409, never the legacy path', () => {
  const cases = [
    popAssignment({ coordinatorIds: [POP_HUB_A, POP_HUB_B, POP_LEAF] }),
    popAssignment({ coordinatorIds: [POP_HUB_A, POP_HUB_A] }),
    popAssignment({ coordinatorIds: [POP_HUB_A, ' hub:bravo '] }),
    popAssignment({ coordinatorIds: [] }),
    popAssignment({ revision: 0 }),
    popAssignment({ revision: '4' }),
    popAssignment({ poolId: '' }),
    'not-an-assignment',
    7,
  ];
  for (const assignment of cases) {
    assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ assignment }))), 'population_setup_required', JSON.stringify(assignment));
  }
  // The assignment is judged BEFORE any identity or admission question is asked.
  assert.equal(popRefusal(classifyIncoming({ assignment: cases[0] })), 'population_setup_required');
  assert.equal(popRefusal(classifyIncoming({ assignment: cases[0], ctmAuth: popAuth(POP_LEAF) })), 'population_setup_required');
});

test('a pool this machine does not hold, or an unusable self id, is setup_required', () => {
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ poolId: 'other-pool' }))), 'population_setup_required');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ poolId: '' }))), 'population_setup_required');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ poolId: undefined }))), 'population_setup_required');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ selfInstanceId: ' hub:alpha ' }))), 'population_setup_required');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ selfInstanceId: 42 }))), 'population_setup_required');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ selfInstanceId: '' }))), 'population_setup_required');
});

test('configured traffic MUST declare the exact assignment digest, before any body', () => {
  const good = assignmentDigest(popAssignment());
  assert.equal(classifyIncoming(popOwnOrigin()).ok, true);
  assert.equal(classifyIncoming(popOwnOrigin({ assignmentDigest: good })).ok, true);
  // Missing, on the original value, is a required-header refusal — never "legacy" and never a body read.
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ assignmentDigest: undefined }))), 'population_digest_required');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ assignmentDigest: null }))), 'population_digest_required');
  assert.equal(popRefusal(classifyIncoming({ assignment: popAssignment(), poolId: POP_POOL, selfInstanceId: POP_HUB_A })), 'population_digest_required');
  // A value that is not this family's digest at all — wrong type, upper case, truncated, padded, overlong.
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ assignmentDigest: 1 }))), 'population_digest_invalid');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ assignmentDigest: Buffer.from(good) }))), 'population_digest_invalid');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ assignmentDigest: good.toUpperCase() }))), 'population_digest_invalid');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ assignmentDigest: good.slice(0, 32) }))), 'population_digest_invalid');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ assignmentDigest: `${good}ff` }))), 'population_digest_invalid');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ assignmentDigest: ` ${good}` }))), 'population_digest_invalid');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ assignmentDigest: 'z'.repeat(64) }))), 'population_digest_invalid');
  // A well-formed digest of a DIFFERENT assignment is the named mismatch.
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ assignmentDigest: assignmentDigest(popAssignment({ revision: 5 })) }))), 'population_assignment_mismatch');
  assert.equal(popRefusal(classifyIncoming(popReplica({ assignmentDigest: good.toUpperCase() }))), 'population_digest_invalid');
});

test('a reordered root list is a different assignment identity', () => {
  const forward = popAssignment();
  const reversed = popAssignment({ coordinatorIds: [POP_HUB_B, POP_HUB_A] });
  assert.equal(validateAssignment(forward).coordinatorIds[0], POP_HUB_A);
  assert.notEqual(assignmentDigest(forward), assignmentDigest(reversed));
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ assignmentDigest: assignmentDigest(reversed) }))), 'population_assignment_mismatch');
});

test('scope is a closed vocabulary and is required on a configured path', () => {
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ scope: 'OWN-ORIGIN' }))), 'population_scope_invalid');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ scope: 'full' }))), 'population_scope_invalid');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ scope: '' }))), 'population_scope_invalid');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ scope: 1 }))), 'population_scope_invalid');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ scope: undefined }))), 'population_scope_required');
  assert.equal(popRefusal(classifyIncoming(popReplica({ scope: undefined }))), 'population_scope_required');
});

test('the domain is a closed vocabulary and is required on a configured path', () => {
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ domain: 'sessions' }))), 'population_domain_invalid');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ domain: ['brain'] }))), 'population_domain_invalid');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ domain: 'Brain' }))), 'population_domain_invalid');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ domain: undefined }))), 'population_domain_required');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ domain: null }))), 'population_domain_required');
});

test('a malformed PRESENT role is refused and never reads as offline', () => {
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ role: 'offline' }))), 'population_role_invalid');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ role: 42 }))), 'population_role_invalid');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ role: { configured: 'true', historyMode: 'offline' } }))), 'population_role_invalid');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ role: { configured: true, historyMode: 'Offline' } }))), 'population_role_invalid');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ role: { configured: true, historyMode: 'offline ' } }))), 'population_role_invalid');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ role: { configured: true, historyMode: true } }))), 'population_role_invalid');
  // The effective mode: the exact persisted value plus a configured role, or on-demand.
  assert.equal(effectiveHistoryMode({ configured: true, historyMode: 'offline' }), 'offline');
  assert.equal(effectiveHistoryMode({ configured: false, historyMode: 'offline' }), 'on-demand');
  assert.equal(effectiveHistoryMode({ configured: true, historyMode: 'existing' }), 'on-demand');
  assert.equal(effectiveHistoryMode({ configured: true, historyMode: 'on-demand' }), 'on-demand');
  assert.equal(effectiveHistoryMode({ configured: true, historyMode: 'Offline' }), 'on-demand');
  assert.equal(effectiveHistoryMode(undefined), 'on-demand');
  assert.equal(effectiveHistoryMode('offline'), 'on-demand');
  // A newly configured population is on-demand even though the legacy row said `existing`, and the
  // role's own enablement is not the data choice.
  assert.equal(effectiveHistoryMode({ configured: true, historyMode: 'existing', enabled: false }), 'on-demand');
  assert.equal(effectiveHistoryMode({ configured: true, historyMode: 'offline', enabled: false }), 'offline');
});

test('a configured path needs an AUTHENTICATED peer identity, never an owner/read principal', () => {
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ ctmAuth: { authenticated: false, principalId: 'owner' } }))), 'population_peer_required');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ ctmAuth: undefined }))), 'population_peer_required');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ ctmAuth: {} }))), 'population_peer_required');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ ctmAuth: { authenticated: true, peerInstanceId: ' box:x ' } }))), 'population_source_invalid');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ ctmAuth: { authenticated: true, peerInstanceId: '' } }))), 'population_source_invalid');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ ctmAuth: { authenticated: true, peerInstanceId: 7 } }))), 'population_source_invalid');
  // A body actor field is never the identity — only `ctmAuth.peerInstanceId` is read.
  const decision = classifyIncoming(popOwnOrigin({ body: { actor: POP_HUB_A }, actor: POP_HUB_A, peerInstanceId: POP_HUB_A }));
  assert.equal(decision.ok, true);
  assert.equal(decision.sourceInstanceId, POP_LEAF);
});

test('this machine never accepts its own identity as a remote source', () => {
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ ctmAuth: popAuth(POP_HUB_A) }))), 'population_source_self');
  assert.equal(popRefusal(classifyIncoming(popReplica({ ctmAuth: popAuth(POP_HUB_B) }))), 'population_source_self');
});

test('own-origin sourceAdmitted and replica primaryAcknowledged must be the exact boolean true', () => {
  for (const truthy of [1, 0, 'true', 'yes', {}, [], 'TRUE']) {
    assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ sourceAdmitted: truthy }))), 'population_source_unknown', String(truthy));
    assert.equal(popRefusal(classifyIncoming(popReplica({ primaryAcknowledged: truthy }))), 'population_primary_ack_required', String(truthy));
  }
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ sourceAdmitted: undefined }))), 'population_source_unknown');
  assert.equal(popRefusal(classifyIncoming(popReplica({ primaryAcknowledged: undefined }))), 'population_primary_ack_required');
  // Replica eligibility is NEVER the incoming-interest admission map: an offline leaf is not a
  // coordinator, its own isAdmittedPeer(primary) is false, and a legitimate ACKed-primary replica
  // must still be accepted from it.
  assert.equal(
    classifyIncoming(popReplica({ selfInstanceId: POP_LEAF, role: popRole({ historyMode: 'offline' }), sourceAdmitted: false })).ok,
    true,
  );
  assert.equal(
    classifyIncoming(popReplica({ selfInstanceId: POP_LEAF, role: popRole({ historyMode: 'offline' }), sourceAdmitted: undefined })).ok,
    true,
  );
  // ...and no truthy admission may admit some OTHER source in the primary's place.
  assert.equal(popRefusal(classifyIncoming(popReplica({ ctmAuth: popAuth(POP_LEAF), sourceAdmitted: true }))), 'population_replica_source_invalid');
  assert.equal(popRefusal(classifyIncoming(popReplica({ ctmAuth: popAuth(POP_HUB_B), sourceAdmitted: true, primaryAcknowledged: true }))), 'population_source_self');
});

test('only the primary accepts an own-origin upload, whatever the role says', () => {
  assert.equal(classifyIncoming(popOwnOrigin()).ok, true);
  assert.equal(classifyIncoming(popOwnOrigin({ domain: 'conversation' })).ok, true);
  assert.equal(classifyIncoming(popOwnOrigin({ role: popRole({ enabled: false }) })).ok, true);
  // A WRONG TARGET with a valid, admitted OTHER source: the target is the reason for the refusal.
  for (const self of [POP_HUB_B, POP_LEAF]) {
    assert.equal(
      popRefusal(classifyIncoming(popOwnOrigin({ selfInstanceId: self, ctmAuth: popAuth('box:delta'), role: popRole({ historyMode: 'offline' }) }))),
      'population_role_unavailable',
      self,
    );
  }
  // The self case stays its own refusal: this machine is never a remote source of itself.
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ selfInstanceId: POP_LEAF, ctmAuth: popAuth(POP_LEAF) }))), 'population_source_self');
});

test('the memory domains are fenced by the TARGET-owned home row; CTM data is not', () => {
  assert.equal(classifyIncoming(popOwnOrigin({ domain: 'legacy', responsibilities: undefined })).ok, true);
  assert.equal(classifyIncoming(popOwnOrigin({ domain: 'legacy', responsibilities: popHome(POP_HUB_B) })).ok, true);
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ responsibilities: undefined }))), 'memory_home_required');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ responsibilities: {} }))), 'memory_home_required');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ responsibilities: popHome(POP_HUB_A, 0) }))), 'memory_home_required');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ responsibilities: popHome(' hub:alpha ') }))), 'memory_home_required');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ responsibilities: { 'memory-home': null } }))), 'memory_home_required');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ responsibilities: popHome(POP_HUB_B) }))), 'memory_home_migration_required');
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ domain: 'conversation', responsibilities: popHome(POP_HUB_B) }))), 'memory_home_migration_required');
  // An accessor is read per call, and a throwing one is NO authority (fail closed).
  assert.equal(classifyIncoming(popOwnOrigin({ responsibilities: () => popHome(POP_HUB_A) })).ok, true);
  assert.equal(popRefusal(classifyIncoming(popOwnOrigin({ responsibilities: () => { throw new Error('db down'); } }))), 'memory_home_required');
});

test('a replica target is the explicit standby or an explicit offline opt-in — never a default', () => {
  assert.equal(classifyIncoming(popReplica()).ok, true);
  assert.equal(classifyIncoming(popReplica({ domain: 'conversation' })).ok, true);
  assert.equal(classifyIncoming(popReplica({ domain: 'legacy', responsibilities: undefined })).ok, true);
  assert.equal(classifyIncoming(popReplica({ role: popRole({ historyMode: 'existing' }) })).ok, true, 'a standby is a target regardless of the legacy row value');
  // A primary maintains no replica of itself: no shared full-feed cycles.
  assert.equal(popRefusal(classifyIncoming(popReplica({ selfInstanceId: POP_HUB_A, ctmAuth: popAuth(POP_LEAF) }))), 'population_role_unavailable');
  // A leaf with no offline opt-in is on-demand BEFORE any body is looked at.
  const onDemandRoles = [
    popRole(),
    popRole({ historyMode: 'existing' }),
    popRole({ historyMode: 'on-demand' }),
    { configured: false, historyMode: 'offline' },
  ];
  for (const role of onDemandRoles) {
    assert.equal(popRefusal(classifyIncoming(popReplica({ selfInstanceId: POP_LEAF, role }))), 'history_on_demand', JSON.stringify(role));
  }
  // The separate, explicit offline choice is the one thing that makes a leaf a replica target.
  assert.equal(classifyIncoming(popReplica({ selfInstanceId: POP_LEAF, role: popRole({ historyMode: 'offline' }) })).ok, true);
  // The source must be the assignment's primary, currently acknowledged.
  assert.equal(popRefusal(classifyIncoming(popReplica({ ctmAuth: popAuth(POP_LEAF) }))), 'population_replica_source_invalid');
  assert.equal(popRefusal(classifyIncoming(popReplica({ primaryAcknowledged: undefined }))), 'population_primary_ack_required');
  // The memory domains are still fenced to the primary's home.
  assert.equal(popRefusal(classifyIncoming(popReplica({ responsibilities: popHome(POP_HUB_B) }))), 'memory_home_migration_required');
  assert.equal(popRefusal(classifyIncoming(popReplica({ responsibilities: undefined }))), 'memory_home_required');
  // With no standby at all, only the explicit offline opt-in can be a replica target.
  const single = popAssignment({ coordinatorIds: [POP_HUB_A] });
  assert.equal(popRefusal(classifyIncoming(popReplica({ assignment: single }))), 'history_on_demand');
  assert.equal(classifyIncoming(popReplica({ assignment: single, selfInstanceId: POP_LEAF, role: popRole({ historyMode: 'offline' }) })).ok, true);
});

test('ids come from the assignment and the auth context only — no roster is consulted', () => {
  const assignment = popAssignment({ coordinatorIds: ['zz-primary', 'zz-standby'] });
  const decision = classifyIncoming({
    assignment,
    assignmentDigest: assignmentDigest(assignment),
    poolId: POP_POOL,
    selfInstanceId: 'zz-primary',
    ctmAuth: popAuth('zz-leaf'),
    scope: 'own-origin',
    sourceAdmitted: true,
    domain: 'legacy',
    responsibilities: undefined,
  });
  assert.equal(decision.ok, true);
  assert.equal(decision.primaryInstanceId, 'zz-primary');
  assert.equal(decision.standbyInstanceId, 'zz-standby');
  assert.equal(decision.sourceInstanceId, 'zz-leaf');
  assert.deepEqual(Object.keys(decision).sort(), ['code', 'domain', 'mode', 'ok', 'primaryInstanceId', 'sourceInstanceId', 'standbyInstanceId', 'status']);
});

test('frozen inputs are never mutated and the decision is a fresh, safe copy', () => {
  const input = popOwnOrigin({ assignmentDigest: assignmentDigest(popAssignment()) });
  Object.freeze(input.assignment.coordinatorIds);
  Object.freeze(input.assignment);
  Object.freeze(input.role);
  Object.freeze(input.responsibilities['memory-home']);
  Object.freeze(input.responsibilities);
  Object.freeze(input.ctmAuth);
  Object.freeze(input);
  const decision = classifyIncoming(input);
  assert.equal(decision.ok, true);
  assert.notEqual(decision, input);
  assert.equal(decision.primaryInstanceId, POP_HUB_A);
  assert.equal(decision.standbyInstanceId, POP_HUB_B);
  assert.equal(decision.sourceInstanceId, POP_LEAF);
  assert.ok(!('assignment' in decision) && !('body' in decision) && !('actor' in decision));
  for (const value of Object.values(decision)) {
    assert.ok(value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number');
  }
  // A refusal is the same shape, with no caller string echoed back.
  const refusedInput = Object.freeze(popOwnOrigin({ scope: 'bogus' }));
  const refused = classifyIncoming(refusedInput);
  assert.equal(refused.code, 'population_scope_invalid');
  assert.equal(refused.mode, null);
  assert.equal(refused.domain, null);
  assert.equal(refused.sourceInstanceId, '');
  assert.equal(refusedInput.scope, 'bogus');
});

test('a non-ok decision is returned unchanged by the batch guard', () => {
  const refused = classifyIncoming(popOwnOrigin({ sourceAdmitted: 1 }));
  assert.equal(refused.ok, false);
  assert.equal(inspectIncomingBatch(refused, { domain: 'brain', body: { entries: [] } }), refused);
  assert.equal(inspectIncomingBatch(undefined, {}), undefined);
  assert.equal(inspectIncomingBatch(null, {}), null);
  assert.equal(inspectIncomingBatch({ ok: false, code: 'x' }, {}).code, 'x');
});

test('the legacy path leaves the old body untouched and claims nothing on its behalf', () => {
  const decision = classifyIncoming({ assignment: null });
  const body = { sessions: [{ id: 's1' }], transcript_file: 'x.jsonl' };
  const before = JSON.stringify(body);
  const out = inspectIncomingBatch(decision, { body });
  assert.equal(out.ok, true);
  assert.equal(out.mode, 'legacy');
  assert.equal(out.sourceOriginId, null);
  assert.equal(out.entryCount, null);
  assert.equal(JSON.stringify(body), before, 'the legacy body is preserved byte for byte');
  assert.equal(Object.keys(out).length, 7, 'the legacy summary carries no body and no hook result');
});

test('an own-origin brain page binds to its declared origin and refuses a mixed page whole', () => {
  const decision = classifyIncoming(popOwnOrigin());
  assert.equal(decision.ok, true);
  const gate = popGate();

  const page = popBrainPage(POP_BRAIN_HOME, [{ origin: POP_BRAIN_HOME, id: 1 }, { origin: POP_BRAIN_HOME, id: 2 }]);
  const accepted = gate.run(decision, { domain: 'brain', body: page });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.mode, 'own-origin');
  assert.equal(accepted.domain, 'brain');
  assert.equal(accepted.sourceOriginId, POP_BRAIN_HOME);
  assert.equal(accepted.entryCount, 2);
  assert.deepEqual(gate.applied, [accepted], 'the caller binds/ACKs exactly once, from the ok summary');
  assert.ok(!('entries' in accepted) && !('body' in accepted), 'the summary never clones the body');
  // The guard has NO hooks: a caller-supplied callback is never invoked, so there is no unawaited
  // side effect hiding behind a pure decision.
  let hookCalls = 0;
  const hooked = inspectIncomingBatch(decision, { domain: 'brain', body: page, onAccepted: () => { hookCalls += 1; } });
  assert.equal(hooked.ok, true);
  assert.equal(hookCalls, 0);

  // An empty page is valid and seeds nothing.
  const empty = inspectIncomingBatch(decision, { domain: 'brain', body: popBrainPage(POP_BRAIN_HOME, []) });
  assert.equal(empty.ok, true);
  assert.equal(empty.entryCount, 0);

  // ONE foreign entry refuses the WHOLE page — nothing is filtered out and no continuity advances.
  gate.applied.length = 0;
  const mixed = popBrainPage(POP_BRAIN_HOME, [{ origin: POP_BRAIN_HOME }, { origin: 'brain home bravo' }, { origin: POP_BRAIN_HOME }]);
  const mixedOut = gate.run(decision, { domain: 'brain', body: mixed });
  assert.equal(mixedOut.ok, false);
  assert.equal(mixedOut.code, 'population_origin_mismatch');
  assert.equal(gate.applied.length, 0, 'no filter-and-ACK on a mixed page: zero caller side effects');
  assert.equal(mixed.entries.length, 3, 'the page itself is never rewritten');

  // The declared origin is mandatory, unpadded, and exactly the response origin.
  assert.equal(inspectIncomingBatch(decision, { domain: 'brain', body: popBrainPage(POP_BRAIN_HOME, [{ id: 1 }]) }).code, 'population_origin_mismatch');
  assert.equal(inspectIncomingBatch(decision, { domain: 'brain', body: popBrainPage(POP_BRAIN_HOME, ['row']) }).code, 'population_origin_mismatch');
  assert.equal(inspectIncomingBatch(decision, { domain: 'brain', body: { sourceInstanceId: ` ${POP_BRAIN_HOME}`, responseOriginInstanceId: ` ${POP_BRAIN_HOME}`, entries: [] } }).code, 'population_origin_mismatch');
  assert.equal(inspectIncomingBatch(decision, { domain: 'brain', body: { sourceInstanceId: POP_BRAIN_HOME, responseOriginInstanceId: `${POP_BRAIN_HOME} `, entries: [] } }).code, 'population_origin_mismatch');
  assert.equal(inspectIncomingBatch(decision, { domain: 'brain', body: { sourceInstanceId: POP_BRAIN_HOME, entries: [] } }).code, 'population_origin_mismatch');
  assert.equal(inspectIncomingBatch(decision, { domain: 'brain', body: { sourceInstanceId: '', responseOriginInstanceId: '', entries: [] } }).code, 'population_origin_mismatch');
  assert.equal(gate.run(decision, { domain: 'brain', body: { sourceInstanceId: POP_BRAIN_HOME, responseOriginInstanceId: POP_BRAIN_HOME, entries: [] } }).ok, true);
  assert.equal(gate.applied.length, 1);

  // Shape failures are named, and a body actor cannot switch the origin the receiver binds.
  assert.equal(inspectIncomingBatch(decision, { domain: 'brain', body: null }).code, 'population_body_invalid');
  assert.equal(inspectIncomingBatch(decision, { domain: 'brain', body: [] }).code, 'population_body_invalid');
  assert.equal(inspectIncomingBatch(decision, { domain: 'brain', body: { sourceInstanceId: POP_BRAIN_HOME, responseOriginInstanceId: POP_BRAIN_HOME } }).code, 'population_batch_invalid');
  assert.equal(inspectIncomingBatch(decision, { domain: 'brain', body: { sourceInstanceId: POP_BRAIN_HOME, responseOriginInstanceId: POP_BRAIN_HOME, entries: 'nope' } }).code, 'population_batch_invalid');
  const actorPage = { actor: 'someone-else', sourceInstanceId: POP_BRAIN_HOME, responseOriginInstanceId: POP_BRAIN_HOME, entries: [{ origin: POP_BRAIN_HOME }] };
  assert.equal(inspectIncomingBatch(decision, { domain: 'brain', body: actorPage }).sourceOriginId, POP_BRAIN_HOME);

  // The batch bound is a refusal, never a truncation.
  const tooMany = popBrainPage(POP_BRAIN_HOME, new Array(MAX_BATCH_ENTRIES + 1).fill({ origin: POP_BRAIN_HOME }));
  assert.equal(inspectIncomingBatch(decision, { domain: 'brain', body: tooMany }).code, 'population_batch_too_large');
  const atBound = popBrainPage(POP_BRAIN_HOME, new Array(MAX_BATCH_ENTRIES).fill({ origin: POP_BRAIN_HOME }));
  assert.equal(inspectIncomingBatch(decision, { domain: 'brain', body: atBound }).ok, true);
  assert.equal(inspectIncomingBatch(decision, { domain: 'brain', body: atBound }).entryCount, MAX_BATCH_ENTRIES);
});

test('a legacy-domain page must agree with the AUTHENTICATED caller on every origin field', () => {
  const decision = classifyIncoming(popOwnOrigin({ domain: 'legacy', responsibilities: undefined }));
  assert.equal(decision.ok, true);
  assert.equal(decision.sourceInstanceId, POP_LEAF);
  const page = (overrides = {}) => ({ sourceInstanceId: POP_LEAF, entries: [], ...overrides });

  const agreeingEntries = [
    { sourceInstanceId: POP_LEAF },
    { source_instance_id: POP_LEAF },
    { originInstanceId: POP_LEAF },
    { origin_instance_id: POP_LEAF },
    {},
  ];
  assert.equal(inspectIncomingBatch(decision, { domain: 'legacy', body: page({ entries: agreeingEntries }) }).ok, true);
  assert.equal(inspectIncomingBatch(decision, { domain: 'legacy', body: page({ responseOriginInstanceId: POP_LEAF }) }).ok, true);
  assert.equal(inspectIncomingBatch(decision, { domain: 'legacy', body: page({ responseOriginInstanceId: POP_HUB_A }) }).code, 'population_origin_mismatch');
  assert.equal(inspectIncomingBatch(decision, { domain: 'legacy', body: page({ sourceInstanceId: POP_HUB_A }) }).code, 'population_origin_mismatch');
  assert.equal(inspectIncomingBatch(decision, { domain: 'legacy', body: page({ sourceInstanceId: ` ${POP_LEAF}` }) }).code, 'population_origin_mismatch');
  assert.equal(inspectIncomingBatch(decision, { domain: 'legacy', body: page({ sourceInstanceId: `${POP_LEAF} ` }) }).code, 'population_origin_mismatch');
  assert.equal(inspectIncomingBatch(decision, { domain: 'legacy', body: page({ sourceInstanceId: undefined }) }).code, 'population_origin_mismatch');
  assert.equal(inspectIncomingBatch(decision, { domain: 'legacy', body: page({ sourceInstanceId: 7 }) }).code, 'population_origin_mismatch');
  assert.equal(inspectIncomingBatch(decision, { domain: 'legacy', body: page({ sourceInstanceId: POP_BRAIN_HOME }) }).code, 'population_origin_mismatch', 'a brain home id is not a machine id');

  for (const entry of [{ sourceInstanceId: POP_HUB_A }, { source_instance_id: POP_HUB_A }, { originInstanceId: POP_HUB_A }, { origin_instance_id: POP_HUB_A }]) {
    assert.equal(inspectIncomingBatch(decision, { domain: 'legacy', body: page({ entries: [entry] }) }).code, 'population_origin_mismatch', JSON.stringify(entry));
  }
  assert.equal(inspectIncomingBatch(decision, { domain: 'legacy', body: page({ entries: ['row'] }) }).code, 'population_origin_mismatch');

  // A mixed page — one local row and one foreign row — is refused whole, and never ACKed.
  const mixed = page({ entries: [{ sourceInstanceId: POP_LEAF, transcript_file: 'a.jsonl' }, { sourceInstanceId: POP_HUB_A }] });
  const gate = popGate();
  const mixedOut = gate.run(decision, { domain: 'legacy', body: mixed });
  assert.equal(mixedOut.ok, false);
  assert.equal(mixedOut.code, 'population_origin_mismatch');
  assert.equal(gate.applied.length, 0, 'the foreign row is not filtered out and nothing is ACKed');
  assert.equal(mixed.entries.length, 2);
});

test('a replica page is shape-checked only — its rows are the native apply step\'s contract', () => {
  const decision = classifyIncoming(popReplica());
  assert.equal(decision.ok, true);
  const gate = popGate();
  const body = { entries: [{ origin: POP_BRAIN_HOME }, { origin: 'somewhere else' }] };
  const before = JSON.stringify(body);
  const out = gate.run(decision, { domain: 'brain', body });
  assert.equal(out.ok, true);
  assert.equal(out.mode, 'replica');
  assert.equal(out.entryCount, 2);
  assert.equal(out.sourceOriginId, null);
  assert.equal(gate.applied.length, 1);
  assert.equal(JSON.stringify(body), before, 'nothing inside the page is filtered or rewritten here');
  assert.equal(inspectIncomingBatch(decision, { domain: 'brain', body: { entries: [] } }).ok, true);
  // A replica page in ANOTHER domain is guarded on its OWN decision: the caller may not re-label a
  // brain decision as a legacy page (that is the named mismatch below).
  const legacyDecision = classifyIncoming(popReplica({ domain: 'legacy', responsibilities: undefined }));
  assert.equal(legacyDecision.domain, 'legacy');
  assert.equal(inspectIncomingBatch(legacyDecision, { domain: 'legacy', body: { entries: [] } }).ok, true);
  assert.equal(inspectIncomingBatch(legacyDecision, { body: { entries: [] } }).ok, true);
  assert.equal(inspectIncomingBatch(decision, { domain: 'brain', body: null }).code, 'population_body_invalid');
  assert.equal(inspectIncomingBatch(decision, { domain: 'brain', body: { entries: {} } }).code, 'population_batch_invalid');
  let hookCalls = 0;
  assert.equal(inspectIncomingBatch(decision, { domain: 'brain', body: { entries: [] }, onAccepted: () => { hookCalls += 1; } }).ok, true);
  assert.equal(hookCalls, 0, 'the guard exposes no side-effect hook at all');
});

test('an unknown mode, a conflicting domain, or a missing domain is a named refusal', () => {
  const forged = { ok: true, status: 200, code: null, mode: 'full', domain: 'brain', sourceInstanceId: POP_LEAF };
  assert.equal(inspectIncomingBatch(forged, { domain: 'brain', body: { entries: [] } }).code, 'population_mode_invalid');
  assert.equal(inspectIncomingBatch({ ok: true, mode: undefined }, { domain: 'brain', body: { entries: [] } }).code, 'population_mode_invalid');
  const decision = classifyIncoming(popOwnOrigin());
  const page = popBrainPage(POP_BRAIN_HOME, []);
  assert.equal(inspectIncomingBatch(decision, { domain: 'sessions', body: page }).code, 'population_domain_invalid');
  // A caller may not re-label a decision into another contract on its way to the guard.
  assert.equal(inspectIncomingBatch(decision, { domain: 'legacy', body: page }).code, 'population_domain_mismatch');
  assert.equal(inspectIncomingBatch(decision, { domain: 'brain', body: page }).ok, true);
  // `domain` may also arrive on the decision itself...
  assert.equal(inspectIncomingBatch(decision, { body: page }).ok, true);
  // ...and a decision that carries NO domain needs one from the call.
  const domainless = { ...decision, domain: null };
  assert.equal(inspectIncomingBatch(domainless, { body: page }).code, 'population_domain_required');
  assert.equal(inspectIncomingBatch(domainless, { domain: 'brain', body: page }).ok, true);
  assert.equal(inspectIncomingBatch(decision, { body: popBrainPage(POP_BRAIN_HOME, []) }).ok, true);
});

test('a brain own-origin page keeps the OPAQUE native origin — internal spaces legal, padding not', () => {
  const decision = classifyIncoming(popOwnOrigin());
  assert.equal(decision.domain, 'brain');
  const page = popBrainPage(POP_BRAIN_HOME, [{ origin: POP_BRAIN_HOME }, { origin: POP_BRAIN_HOME }]);
  const out = inspectIncomingBatch(decision, { domain: 'brain', body: page });
  assert.equal(out.ok, true);
  assert.equal(out.sourceOriginId, POP_BRAIN_HOME, 'a native home id is forwarded byte for byte');
  assert.equal(inspectIncomingBatch(decision, { domain: 'brain', body: popBrainPage(` ${POP_BRAIN_HOME}`, []) }).code, 'population_origin_mismatch');
  assert.equal(inspectIncomingBatch(decision, { domain: 'brain', body: popBrainPage(`${POP_BRAIN_HOME} `, []) }).code, 'population_origin_mismatch');
  // Every entry is the SAME native origin: a second brain home is not this page's origin.
  assert.equal(inspectIncomingBatch(decision, { domain: 'brain', body: popBrainPage(POP_BRAIN_HOME, [{ origin: 'brain home bravo' }]) }).code, 'population_origin_mismatch');
});

test('a conversation own-origin page is CTM-namespaced — the caller\'s own id, never a victim\'s', () => {
  const decision = classifyIncoming(popOwnOrigin({ domain: 'conversation' }));
  assert.equal(decision.ok, true);
  assert.equal(decision.sourceInstanceId, POP_LEAF);
  const gate = popGate();

  // The producer always supplies the response origin; every entry and every alias agrees with it.
  const entry = { origin: POP_LEAF, sourceInstanceId: POP_LEAF, source_instance_id: POP_LEAF, originInstanceId: POP_LEAF, origin_instance_id: POP_LEAF };
  const accepted = gate.run(decision, { domain: 'conversation', body: { sourceInstanceId: POP_LEAF, responseOriginInstanceId: POP_LEAF, entries: [entry] } });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.sourceOriginId, POP_LEAF);
  assert.equal(gate.applied.length, 1);
  assert.equal(inspectIncomingBatch(decision, { domain: 'conversation', body: { sourceInstanceId: POP_LEAF, responseOriginInstanceId: POP_LEAF, entries: [] } }).ok, true, 'an empty conversation page is valid');

  // A PEER CLAIMING A VICTIM'S ORIGIN is refused whole, with zero accepted side effects.
  gate.applied.length = 0;
  const victim = { sourceInstanceId: 'box:victim', responseOriginInstanceId: 'box:victim', entries: [{ origin: 'box:victim' }] };
  assert.equal(gate.run(decision, { domain: 'conversation', body: victim }).code, 'population_origin_mismatch');
  const mixed = { sourceInstanceId: POP_LEAF, responseOriginInstanceId: POP_LEAF, entries: [{ origin: POP_LEAF }, { origin: 'box:victim' }] };
  assert.equal(gate.run(decision, { domain: 'conversation', body: mixed }).code, 'population_origin_mismatch');
  const aliasConflict = { sourceInstanceId: POP_LEAF, responseOriginInstanceId: POP_LEAF, entries: [{ origin: POP_LEAF, originInstanceId: 'box:victim' }] };
  assert.equal(gate.run(decision, { domain: 'conversation', body: aliasConflict }).code, 'population_origin_mismatch');
  const sourceConflict = { sourceInstanceId: POP_LEAF, responseOriginInstanceId: POP_LEAF, entries: [{ origin: POP_LEAF, source_instance_id: 'box:victim' }] };
  assert.equal(gate.run(decision, { domain: 'conversation', body: sourceConflict }).code, 'population_origin_mismatch');
  assert.equal(gate.applied.length, 0, 'a foreign or conflicting origin never binds, applies or ACKs');
  assert.equal(mixed.entries.length, 2, 'the page is never rewritten or filtered');

  // CTM ids are strict here: padding is a different id, the response origin is mandatory, and a
  // native brain home id is not a CTM conversation origin.
  assert.equal(inspectIncomingBatch(decision, { domain: 'conversation', body: { sourceInstanceId: ` ${POP_LEAF}`, responseOriginInstanceId: ` ${POP_LEAF}`, entries: [] } }).code, 'population_origin_mismatch');
  assert.equal(inspectIncomingBatch(decision, { domain: 'conversation', body: { sourceInstanceId: POP_LEAF, responseOriginInstanceId: `${POP_LEAF} `, entries: [] } }).code, 'population_origin_mismatch');
  assert.equal(inspectIncomingBatch(decision, { domain: 'conversation', body: { sourceInstanceId: POP_LEAF, entries: [] } }).code, 'population_origin_mismatch');
  assert.equal(inspectIncomingBatch(decision, { domain: 'conversation', body: { sourceInstanceId: POP_BRAIN_HOME, responseOriginInstanceId: POP_BRAIN_HOME, entries: [] } }).code, 'population_origin_mismatch');
});

test('a conversation replica names the assignment primary; a brain replica stays opaque and multi-origin', () => {
  const conversation = classifyIncoming(popReplica({ domain: 'conversation' }));
  assert.equal(conversation.ok, true);
  assert.equal(conversation.primaryInstanceId, POP_HUB_A);
  const gate = popGate();
  assert.equal(gate.run(conversation, { domain: 'conversation', body: { sourceInstanceId: POP_HUB_A, entries: [{ origin: POP_HUB_A }, { origin: POP_BRAIN_HOME }] } }).ok, true);
  assert.equal(gate.applied.length, 1);
  for (const source of [POP_LEAF, POP_HUB_B, ` ${POP_HUB_A}`, POP_BRAIN_HOME, undefined]) {
    assert.equal(gate.run(conversation, { domain: 'conversation', body: { sourceInstanceId: source, entries: [] } }).code, 'population_origin_mismatch', String(source));
  }
  assert.equal(gate.applied.length, 1, 'those refusals added no side effect');

  const brain = classifyIncoming(popReplica());
  assert.equal(inspectIncomingBatch(brain, { domain: 'brain', body: { entries: [{ origin: POP_BRAIN_HOME }, { origin: 'brain home bravo' }] } }).ok, true);
  assert.equal(inspectIncomingBatch(brain, { domain: 'brain', body: { sourceInstanceId: POP_BRAIN_HOME, entries: [] } }).ok, true);

  // The whole-body bound applies to replicas too — a refusal, never a truncation.
  const tooMany = { sourceInstanceId: POP_HUB_A, entries: new Array(MAX_BATCH_ENTRIES + 1).fill({ origin: POP_HUB_A }) };
  assert.equal(inspectIncomingBatch(conversation, { domain: 'conversation', body: tooMany }).code, 'population_batch_too_large');
  const atBound = { sourceInstanceId: POP_HUB_A, entries: new Array(MAX_BATCH_ENTRIES).fill({ origin: POP_HUB_A }) };
  assert.equal(inspectIncomingBatch(conversation, { domain: 'conversation', body: atBound }).ok, true);
});

// ------------------------------------------------------------------------------------------------
// The NATIVE POPULATION DATA PRODUCER (lib/population-data.js): the two LEAD-DIAGNOSED
// proof/queue boundary gaps. These cases drive the REAL `createPopulationData` through a minimal fake
// Memda / CTM owner db / runtime / hub role / origin binding — pure DI, so no API route, no db
// module, no server, no port, no real brain, no env and no filesystem. Time is a fake clock the test
// advances itself and a parked read is a promise the test resolves: nothing here sleeps.
//
// THE TRANSPORT SEAM. The producer destructures `createTransport` at module load, so this file wraps
// that ONE export BEFORE the producer is first required and keeps every options object it is handed.
// No wire edit is needed for the producer's own `beforeDispatch` callback to be exercised directly.
//
// NOT MEASURED HERE, ON PURPOSE: the "a page parked in the shared bulk queue must re-take its
// permission after admission" case. The producer now HANDS the transport that callback (asserted
// below), but consuming it — inside the transport's own send, after admission and before fetch —
// belongs to the transport workstream. A case here would pass while the wire still ignored the
// callback, so this file keeps it unmeasured rather than pretending otherwise.

const PD_TRANSPORT_PATH = require.resolve('../lib/population-data-transport');
const pdTransportModule = require('../lib/population-data-transport');
const pdRealCreateTransport = pdTransportModule.createTransport;
const pdTransportOptions = [];
pdTransportModule.createTransport = (options) => {
  pdTransportOptions.push(options);
  return pdRealCreateTransport(options);
};
// A FRESH load of the producer AFTER the wrap, so its module-level destructure sees the wrapper.
delete require.cache[require.resolve('../lib/population-data')];
const { createPopulationData } = require('../lib/population-data');

const PD_POOL = 'pool-5e';
const PD_HUB = 'hub-5e';
const PD_LEAF = 'box-5e';
const PD_STANDBY = 'hub-5e-b';
const PD_DIGEST = 'digest-5e-1';
const PD_BRAIN_ORIGIN = 'brain origin 5e';
const PD_MEMDA_VECTOR = '/api/memda/sync/v2/vector';

/** One cached machine row, in the shape the transport itself dials (`resolveRowUrl`). */
function pdRow(instanceId, overrides = {}) {
  const url = `http://${instanceId}.test:1`;
  return { instanceId, displayName: instanceId, url, urls: [url], enabled: true, ...overrides };
}

/** A deterministic park: the fake read announces itself (`reached`), then waits for `release()`. */
function pdDeferred() {
  const box = {};
  const gate = new Promise((resolve) => { box.release = resolve; });
  const reached = new Promise((resolve) => { box.reached = resolve; });
  return { gate, reached, release: () => box.release(), signal: () => box.reached() };
}

/**
 * The producer's whole world, as `deps`. Everything the module reaches for is here and nothing else is:
 * a fake clock, a fake Memda `requestJson`, a fake CTM owner db, and the runtime/hub-role/binding
 * facades. `state` is mutable on purpose — a case flips one field to make the NEXT tick fail.
 */
function pdHarness(overrides = {}) {
  const state = {
    clock: 5_000,
    digest: PD_DIGEST,
    self: PD_HUB,
    roots: [PD_HUB],
    acknowledged: [PD_HUB],
    admitted: [],
    home: PD_HUB,
    rows: [pdRow(PD_HUB), pdRow(PD_STANDBY)],
    brainStatus: 200,
    brainThrows: false,
    conversationThrows: false,
    brainSeedDone: true,
    conversationSeedDone: true,
    brainGate: null,
    conversationGate: null,
    ...overrides,
  };
  const dials = [];
  const bulk = [];
  const deps = {
    now: () => state.clock,
    memda: {
      requestJson: async (pathname) => {
        const url = new URL(pathname, 'http://127.0.0.1');
        if (url.pathname !== PD_MEMDA_VECTOR) return { status: 404, json: null };
        if (state.brainThrows) throw new Error('memda-vector-boom');
        if (state.brainGate) { state.brainGate.signal(); await state.brainGate.gate; }
        if (state.brainStatus !== 200) return { status: state.brainStatus, json: { ok: false, error: 'boom' } };
        return {
          status: 200,
          json: { instanceId: PD_BRAIN_ORIGIN, vector: {}, clockSeedDone: state.brainSeedDone, membership: {} },
        };
      },
    },
    db: {
      conversationSyncVector: async () => {
        if (state.conversationThrows) throw new Error('owner-vector-boom');
        if (state.conversationGate) { state.conversationGate.signal(); await state.conversationGate.gate; }
        return { instanceId: state.self, vector: {}, seedDone: state.conversationSeedDone };
      },
      conversationSyncChanges: async () => ({ entries: [], more: false }),
      conversationSyncApply: async () => ({ ok: true, vector: {} }),
    },
    runtime: {
      snapshot: () => ({
        configured: true,
        revision: 9,
        assignmentDigest: state.digest,
        self: state.self,
        roots: [...state.roots],
        poolId: PD_POOL,
        admittedPeerIds: [...state.admitted],
        acknowledgedTargets: [...state.acknowledged],
      }),
      isAdmittedPeer: (peerId) => state.admitted.includes(peerId),
    },
    hubRole: {
      currentMachineResponsibilities: () => ({ 'memory-home': { name: 'memory-home', assigneeInstanceId: state.home, revision: 4 } }),
      currentHubRole: () => ({ configured: true, enabled: true, historyMode: 'on-demand', revision: 4 }),
    },
    originBinding: {
      bindOrigin: async () => ({ ok: true }),
      readOrigin: async () => null,
    },
    machineRow: (peerId) => state.rows.find((row) => row.instanceId === peerId) || null,
    // The shared bulk scheduler is reached through the producer's own `runBulk` seam: this stand-in
    // admits immediately. The QUEUED case is deliberately unmeasured here (see the note above).
    runBulk: async (request, send) => { bulk.push(request); return send(); },
    fetchImpl: async (url) => { dials.push(String(url)); throw new Error('a producer unit case must never dial'); },
    peerHeadersFor: () => ({}),
  };
  return { state, deps, dials, bulk };
}

test('(1): a FAILED tick at the SAME digest cannot keep the previous tick\'s ready', async () => {
  const { state, deps, dials, bulk } = pdHarness();
  const producer = createPopulationData(deps);

  const first = await producer.tick();
  assert.equal(first.ok, true);
  let snap = producer.snapshot();
  assert.equal(snap.ready, true);
  assert.equal(snap.readyDigest, PD_DIGEST);
  assert.deepEqual(snap.proofs.homeVerified, { brain: true, conversation: true });
  assert.equal(snap.observedAt, 5_000);
  assert.deepEqual(dials, []); // a primary proves its own home locally — no dial at all
  assert.deepEqual(bulk, []);

  // THE GAP: the NEXT tick's brain local read is refused. The digest is UNCHANGED — nothing was
  // reconfigured and neither stop() nor configure() was called.
  state.clock = 6_000;
  state.brainStatus = 503;
  const second = await producer.tick();
  assert.equal(second.ok, false);
  snap = producer.snapshot();
  assert.equal(snap.digest, PD_DIGEST);
  assert.equal(snap.ready, false);
  assert.equal(snap.readyReason, 'local_home_unverified');
  assert.equal(snap.proofs.homeVerified.brain, false);
  assert.equal(snap.proofs.proofDigests.brain, null);
  assert.equal(snap.ownUpload.brain.caughtUp, false);
  assert.equal(snap.ownUpload.brain.homeVerified, false);
  // The drop is PER DOMAIN: the other domain DID re-prove inside this same tick.
  assert.equal(snap.proofs.homeVerified.conversation, true);
  // The last ACTUAL success and the failed tick's own diagnostics survive; nothing is freshened.
  assert.equal(snap.observedAt, 5_000);
  assert.equal(snap.ownUpload.brain.observedAt, 5_000);
  assert.equal(snap.ownUpload.brain.ownOriginId, PD_BRAIN_ORIGIN);
  assert.equal(snap.lastTickAt, 6_000); // the tick did run, and says so
  assert.deepEqual(dials, []);

  // Recovery: a positive tick proves both domains again, at the new stamp.
  state.clock = 7_000;
  state.brainStatus = 200;
  const third = await producer.tick();
  assert.equal(third.ok, true);
  snap = producer.snapshot();
  assert.equal(snap.ready, true);
  assert.equal(snap.readyReason, 'per_node_verified');
  assert.deepEqual(snap.proofs.homeVerified, { brain: true, conversation: true });
  assert.equal(snap.observedAt, 7_000);
  assert.equal(snap.ownUpload.brain.observedAt, 7_000);
});

test('(1): a THROWING owner read and a pending seed each leave their domain unproved', async () => {
  const { state, deps } = pdHarness();
  const producer = createPopulationData(deps);
  await producer.tick();
  assert.equal(producer.snapshot().ready, true);

  state.clock = 6_000;
  state.conversationThrows = true;
  const threw = await producer.tick();
  assert.equal(threw.ok, false);
  let snap = producer.snapshot();
  assert.equal(snap.digest, PD_DIGEST);
  assert.equal(snap.ready, false);
  assert.equal(snap.readyReason, 'local_home_unverified');
  assert.equal(snap.proofs.homeVerified.brain, true); // re-proved by THIS tick
  assert.equal(snap.proofs.homeVerified.conversation, false);
  assert.equal(snap.proofs.proofDigests.conversation, null);
  assert.equal(snap.observedAt, 5_000);

  state.clock = 7_000;
  state.conversationThrows = false;
  state.brainSeedDone = false; // an early `continue`, never a stale proof
  const seeded = await producer.tick();
  assert.equal(seeded.ok, false);
  assert.deepEqual(seeded.results.brain, { ok: false, state: 'seed_pending', domain: 'brain' });
  snap = producer.snapshot();
  assert.equal(snap.ready, false);
  assert.equal(snap.proofs.homeVerified.brain, false);
  assert.equal(snap.proofs.homeVerified.conversation, true);
  assert.equal(snap.observedAt, 5_000);
});

test('(1): a moved memory-home is a named refusal before any local read; recovery re-proves', async () => {
  const { state, deps, dials } = pdHarness();
  const producer = createPopulationData(deps);
  await producer.tick();
  assert.equal(producer.snapshot().ready, true);

  state.clock = 6_000;
  state.home = PD_LEAF; // the pool's memory-home now names another machine
  const moved = await producer.tick();
  assert.deepEqual(moved, { ok: false, code: 'memory_home_migration_required' });
  let snap = producer.snapshot();
  assert.equal(snap.digest, PD_DIGEST);
  assert.equal(snap.ready, false);
  assert.equal(snap.readyReason, 'memory_home_unverified');
  assert.deepEqual(snap.proofs.homeVerified, { brain: false, conversation: false });
  assert.equal(snap.observedAt, 5_000);
  assert.deepEqual(dials, []);

  state.clock = 7_000;
  state.home = PD_HUB;
  const recovered = await producer.tick();
  assert.equal(recovered.ok, true);
  snap = producer.snapshot();
  assert.equal(snap.ready, true);
  assert.equal(snap.observedAt, 7_000);
});

test('(1): a coalesced caller joins the in-flight tick and drops none of its proofs', async () => {
  const { state, deps } = pdHarness();
  const producer = createPopulationData(deps);
  await producer.tick();
  assert.equal(producer.snapshot().ready, true);

  // Park the NEXT tick on its conversation read: by then it has already re-published the brain proof.
  const gate = pdDeferred();
  state.conversationGate = gate;
  const ticked = producer.tick();
  await gate.reached;
  assert.equal(producer.snapshot().proofs.homeVerified.brain, true); // this tick's own, fresh proof
  assert.equal(producer.snapshot().ready, false); // …while the tick as a whole is still pending

  // A second caller joins the SAME in-flight tick, and must not drop the proof above.
  assert.equal(producer.tick(), ticked);
  gate.release();
  await ticked;
  assert.equal(producer.snapshot().ready, true);
  state.conversationGate = null;
});

test('(2): createTransport receives a closed beforeDispatch permission callback', async () => {
  // A non-primary box whose BOTH local reads fail: the tick builds its transport and then refuses at
  // the first read of each domain, so no page is ever dialled.
  const { state, deps, dials, bulk } = pdHarness({
    self: PD_LEAF,
    admitted: [PD_STANDBY],
    brainStatus: 500,
    conversationThrows: true,
  });
  const producer = createPopulationData(deps);
  const capturedBefore = pdTransportOptions.length;
  await producer.tick();
  assert.deepEqual(dials, []);
  assert.deepEqual(bulk, []);

  const options = pdTransportOptions[capturedBefore];
  assert.equal(typeof options.beforeDispatch, 'function');
  // The producer hands over NO route, URL, path or payload: those stay the transport's own authority.
  for (const forbidden of ['url', 'path', 'pathname', 'route', 'body', 'payload']) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(options, forbidden),
      false,
      `the producer never hands the transport a ${forbidden}`,
    );
  }
  const { beforeDispatch } = options;

  // The argument object is FROZEN: a callback that wrote a URL/body through it (or kept it) would throw.
  const ownOrigin = Object.freeze({ peerId: PD_HUB, scope: 'own-origin', domain: 'brain', method: 'POST' });
  assert.deepEqual(beforeDispatch(ownOrigin), { ok: true });
  // …and the verdict is METHOD-independent: a revoked permission must stop a GET/checkpoint too.
  assert.deepEqual(beforeDispatch({ ...ownOrigin, method: 'GET' }), { ok: true });
  // A replica target the runtime currently admits, with an enabled row, is allowed.
  assert.deepEqual(beforeDispatch({ peerId: PD_STANDBY, scope: 'replica', domain: 'conversation', method: 'POST' }), { ok: true });
  // A peer the runtime does NOT admit is refused whatever its row says (the coordinator rule is the
  // runtime admission's own, never re-derived here).
  assert.deepEqual(
    beforeDispatch({ peerId: PD_LEAF, scope: 'replica', domain: 'conversation', method: 'POST' }),
    { ok: false, code: 'population_not_admitted' },
  );

  // A LOST acknowledgement stops an own-origin write...
  state.acknowledged = [];
  assert.deepEqual(beforeDispatch(ownOrigin), { ok: false, code: 'population_primary_ack_required' });
  state.acknowledged = [PD_HUB];
  // ...and a row that is no longer enabled stops it too (the same fact the transport re-checks).
  state.rows = state.rows.map((row) => (row.instanceId === PD_HUB ? { ...row, enabled: false } : row));
  assert.deepEqual(beforeDispatch(ownOrigin), { ok: false, code: 'population_setup_required' });
  state.rows = state.rows.map((row) => (row.instanceId === PD_HUB ? { ...row, enabled: true } : row));
  // An admitted replica target with no row at all is refused the same way.
  state.admitted = [PD_STANDBY, 'box-5e-offline'];
  assert.deepEqual(
    beforeDispatch({ peerId: 'box-5e-offline', scope: 'replica', domain: 'brain', method: 'POST' }),
    { ok: false, code: 'population_setup_required' },
  );

  // Closed vocabularies: an unknown scope and an unknown domain are refused, never guessed.
  assert.deepEqual(
    beforeDispatch({ peerId: PD_HUB, scope: 'full-feed', domain: 'brain', method: 'POST' }),
    { ok: false, code: 'population_scope_invalid' },
  );
  assert.deepEqual(
    beforeDispatch({ peerId: PD_HUB, scope: 'own-origin', domain: 'history', method: 'POST' }),
    { ok: false, code: 'population_domain_invalid' },
  );

  // The tick's own fences still come first: a configuration/digest change...
  state.digest = 'digest-5e-2';
  assert.deepEqual(beforeDispatch(ownOrigin), { ok: false, code: 'population_configuration_changed' });
  state.digest = PD_DIGEST;
  assert.deepEqual(beforeDispatch(ownOrigin), { ok: true });
  // ...a memory-home that has moved off the primary...
  state.home = PD_LEAF;
  assert.deepEqual(beforeDispatch(ownOrigin), { ok: false, code: 'memory_home_migration_required' });
  state.home = PD_HUB;
  assert.deepEqual(beforeDispatch(ownOrigin), { ok: true });
  // ...and a stopped producer, for a plain GET as much as for an apply POST.
  producer.stop();
  assert.deepEqual(beforeDispatch({ ...ownOrigin, method: 'GET' }), { ok: false, code: 'population_cancelled' });

  assert.deepEqual(dials, []);
  assert.deepEqual(bulk, []);
});
