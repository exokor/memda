'use strict';

// The ACTUAL producer (lib/population-data.js) is driven through its REAL JSON transport
// (lib/population-data-transport.js) against peer receivers
// that enforce the ACTUAL receive-side rules — the closed `X-CTM-Population-Scope` vocabulary, the
// assignment digest header, the per-origin selector, the domain-specific origin rules and a REAL
// `since` filter — never an accept-anything stub.
//
// WHAT IS PROVEN HERE. N = 1, 2, 3, 10, 100 boxes each upload ONLY their own origin exactly ONCE,
// measured in ACTUAL encoded body bytes; every ENABLED hub never multiplies the feed (at most ONE
// full primary -> standby exchange); the upload cursor comes from the TARGET's own key (so a primary
// that lost data gets the missing rows RESENT); the primary's replica feed carries EVERY origin it
// holds; a repeated unchanged tick writes ZERO apply pages; and every fault is a NAMED refusal with no
// cursor advance and no local write.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPopulationData } = require('../lib/population-data');
const { createTransport } = require('../lib/population-data-transport');
const bulkBudget = require('../lib/population-bulk-budget');
const { storageBrandHeaders } = require('@memda/shared/storage-brand');

const DIGEST = 'b'.repeat(64);
const POOL = 'pool-1';
const PRIMARY = 'ctm-primary';
const STANDBY = 'ctm-standby';
const PRIMARY_BRAIN = 'brain-primary';
const STANDBY_BRAIN = 'brain-standby';
const BRAND = storageBrandHeaders();
const BRAND_VALUE = BRAND['X-CTM-Storage-Brand'];
const HOME_HEADER = 'X-CTM-Memory-Sync-Home';

function jsonReply(body, { status = 200, brand = BRAND_VALUE } = {}) {
  return {
    ok: status < 400,
    status,
    headers: { get: (name) => (String(name).toLowerCase() === 'x-ctm-storage-brand' ? brand : null) },
    text: async () => JSON.stringify(body),
  };
}

/** `{origin: {rowId: seq}}` -> the version vector (highest seq per origin). */
function vvOf(store) {
  const out = {};
  for (const [origin, rows] of store) {
    let max = 0;
    for (const seq of rows.values()) max = Math.max(max, Number(seq) || 0);
    if (max) out[origin] = max;
  }
  return out;
}

/**
 * A peer CTM's native front, enforcing the receive-side contract the real routes enforce:
 *   * `X-CTM-Population-Scope` is REQUIRED and CLOSED (`own-origin` | `replica`); the DOMAIN comes
 *     from the route, never from the header;
 *   * `X-CTM-Population-Assignment` must be this assignment's ORIGINAL digest;
 *   * `own-origin` brain pages must declare a home claim that is also the page's response origin and
 *     every entry's origin; `own-origin` CTM (conversation) pages must declare the AUTHENTICATED
 *     caller id;
 *   * `replica` pages must come from the primary's native id and carry a boolean `populationMore`;
 *   * a vector read honours the `originInstanceId` selector (one origin) or answers the FULL vector.
 * `reset()` empties the store, which is what a primary that lost data looks like to a leaf.
 */
function peerReceiver({ instanceId, nativeId, replicaSourceNativeId = null, replicaSourceCtmId = null, membershipHome = null, ackOverride = null }) {
  const brain = new Map();
  const conversation = new Map();
  const requests = [];
  const replicaPages = [];
  function storeOf(isBrain) { return isBrain ? brain : conversation; }
  function merge(store, origin, entries, keyOf, seqOf) {
    const rows = store.get(origin) || new Map();
    for (const entry of entries) {
      const key = String(keyOf(entry));
      rows.set(key, Math.max(Number(rows.get(key) || 0), Number(seqOf(entry)) || 0));
    }
    store.set(origin, rows);
  }
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url);
    const headers = options.headers || {};
    const body = options.body ? JSON.parse(options.body) : null;
    const isBrain = parsed.pathname.startsWith('/api/sync/brain/');
    // The identity namespace is PER DOMAIN: the memory domain speaks Memda brain ids, while CTM
    // conversation data speaks the AUTHENTICATED CTM machine id. Reusing the brain id for both
    // domains would make this fake refuse (403) every real conversation exchange.
    const expectedReplicaSource = isBrain ? replicaSourceNativeId : (replicaSourceCtmId || PRIMARY);
    const record = {
      pathname: parsed.pathname,
      caller: headers['X-CTM-Instance-Id'],
      scope: headers['X-CTM-Population-Scope'],
      digest: headers['X-CTM-Population-Assignment'],
      home: headers[HOME_HEADER],
      query: parsed.search
        .replace(/^\?/, '')
        .split('&')
        .filter(Boolean)
        .sort()
        .join('&'),
      method: options.method,
      body,
    };
    requests.push(record);
    if (headers['X-CTM-Storage-Brand'] !== BRAND_VALUE) return jsonReply({ error: 'storage_brand_mismatch' }, { status: 409, brand: 'other-brand' });
    if (record.scope !== 'own-origin' && record.scope !== 'replica') return jsonReply({ error: 'population_scope_invalid' }, { status: 400 });
    if (record.digest !== DIGEST) return jsonReply({ error: 'population_digest_required' }, { status: 400 });
    const store = storeOf(isBrain);
    const origin = parsed.searchParams.get('originInstanceId');
    if (parsed.pathname.endsWith('/vector')) {
      if (isBrain && parsed.searchParams.get('includeMembership') !== null && record.scope !== undefined) {
        // accepted: the membership read rides the same query
      }
      const full = vvOf(store);
      const vector = origin ? (full[origin] ? { [origin]: full[origin] } : {}) : full;
      return jsonReply({
        ok: true,
        instanceId: isBrain ? nativeId : instanceId,
        vector,
        ...(isBrain ? { membership: { homeInstanceId: membershipHome } } : {}),
        clockSeedDone: true,
        seedDone: true,
      });
    }
    if (!body || typeof body !== 'object') return jsonReply({ error: 'population_body_invalid' }, { status: 400 });
    if (record.scope === 'own-origin') {
      const declared = body.sourceInstanceId;
      if (isBrain) {
        if (typeof declared !== 'string' || !declared || declared !== declared.trim()) return jsonReply({ error: 'population_origin_mismatch' }, { status: 409 });
        if (body.responseOriginInstanceId !== declared) return jsonReply({ error: 'population_origin_mismatch' }, { status: 409 });
        for (const entry of body.entries) if (entry.origin !== declared) return jsonReply({ error: 'population_origin_mismatch' }, { status: 409 });
        merge(store, declared, body.entries, (entry) => entry.rowId, (entry) => entry.seq);
      } else {
        if (typeof declared !== 'string' || /\s/.test(declared) || declared !== record.caller) return jsonReply({ error: 'population_origin_mismatch' }, { status: 409 });
        for (const entry of body.entries) {
          for (const key of ['sourceInstanceId', 'originInstanceId']) {
            if (entry[key] !== undefined && entry[key] !== declared) return jsonReply({ error: 'population_origin_mismatch' }, { status: 409 });
          }
          if (entry.origin !== undefined && entry.origin !== declared) return jsonReply({ error: 'population_origin_mismatch' }, { status: 409 });
        }
        merge(store, declared, body.entries, (entry) => entry.stableKey, (entry) => entry.originSeq);
      }
      const full = vvOf(store);
      return jsonReply({ ok: true, applied: body.entries.length, vector: { [declared]: Number(full[declared] || 0) } });
    }
    // replica: only the primary's native id may feed this target, and every page says whether more is
    // still coming. The target answers with its OWN full vector.
    if (expectedReplicaSource && body.sourceInstanceId !== expectedReplicaSource) {
      return jsonReply({ error: 'population_replica_source_invalid' }, { status: 403 });
    }
    if (typeof body.populationMore !== 'boolean') return jsonReply({ error: 'population_body_invalid' }, { status: 400 });
    if (!Array.isArray(body.entries)) return jsonReply({ error: 'population_batch_invalid' }, { status: 400 });
    for (const entry of body.entries) {
      const entryOrigin = String(entry.origin);
      // Each domain keeps its OWN native identity fields: the memory domain indexes by `rowId`/`seq`,
      // CTM conversation data by `stableKey`/`originSeq`.
      if (isBrain) merge(store, entryOrigin, [entry], (item) => item.rowId, (item) => item.seq);
      else merge(store, entryOrigin, [entry], (item) => item.stableKey, (item) => item.originSeq);
    }
    const fullVector = vvOf(store);
    replicaPages.push({
      domain: isBrain ? 'brain' : 'conversation',
      sourceInstanceId: body.sourceInstanceId,
      entries: body.entries.length,
      populationMore: body.populationMore,
      origins: [...new Set(body.entries.map((entry) => String(entry.origin)))].sort(),
      home: record.home,
      // The EXACT encoded request bytes this fake actually received (only recorded for an ACKed page).
      bytes: options.body ? Buffer.byteLength(options.body, 'utf8') : 0,
    });
    return jsonReply({ ok: true, applied: body.entries.length, vector: ackOverride ? ackOverride(body, fullVector) : fullVector });
  };
  return {
    instanceId,
    nativeId,
    requests,
    replicaPages,
    fetchImpl,
    brainVector: () => vvOf(brain),
    conversationVector: () => vvOf(conversation),
    /** Put rows into a store directly — the "the peer already/lost data" fixture seam. */
    seed(origin, rows, { conversation: asConversation = false } = {}) {
      const store = asConversation ? conversation : brain;
      merge(store, origin, rows, (entry) => entry.rowId || entry.stableKey, (entry) => entry.seq || entry.originSeq);
    },
    reset() {
      brain.clear();
      conversation.clear();
    },
  };
}

/** One local box: a Memda brain store and a CTM conversation store, BOTH filtering by `since`. */
function localBox({ ctmId, brainOriginId, convOriginId = null, brainRows = [], convRows = [], membershipHome = null }) {
  const convId = convOriginId || ctmId;
  const memdaCalls = [];
  const localApplies = [];
  const brainRowsFiltered = (scopeOwn, since) => brainRows
    .filter((row) => (scopeOwn ? row.origin === brainOriginId : true))
    .filter((row) => Number(row.seq) > (Number(since && since[row.origin]) || 0));
  const convRowsFiltered = (scopeOwn, since) => convRows
    .filter((row) => (scopeOwn ? row.origin === convId : true))
    .filter((row) => Number(row.originSeq) > (Number(since && since[row.origin]) || 0));
  const memda = {
    async requestJson(pathname, options = {}) {
      memdaCalls.push(`${options.method || 'GET'} ${pathname}`);
      if (pathname.startsWith('/api/memda/sync/v2/vector')) {
        const params = new URLSearchParams(pathname.split('?')[1] || '');
        if (params.get('scope') !== 'local-origin') return { status: 400, json: { error: 'invalidOriginSelector' } };
        const own = brainRows.filter((row) => row.origin === brainOriginId);
        const max = own.reduce((top, row) => Math.max(top, Number(row.seq) || 0), 0);
        return { status: 200, json: { instanceId: brainOriginId, vector: { [brainOriginId]: max }, membership: { homeInstanceId: membershipHome }, clockSeedDone: true } };
      }
      if (pathname === '/api/memda/sync/v2/changes') {
        const scopeOwn = options.body && options.body.scope === 'local-origin';
        return { status: 200, json: { entries: brainRowsFiltered(scopeOwn, options.body && options.body.since), more: false, clockSeedDone: true } };
      }
      if (pathname === '/api/memda/sync/v2/apply') {
        localApplies.push({ body: options.body, headers: options.headers || {} });
        return { status: 200, json: { applied: 0, vector: {} } };
      }
      return { status: 404, json: { error: 'not_found' } };
    },
  };
  const db = {
    async conversationSyncVector() {
      const own = convRows.filter((row) => row.origin === convId);
      const max = own.reduce((top, row) => Math.max(top, Number(row.originSeq) || 0), 0);
      return { instanceId: convId, vector: { [convId]: max }, seedDone: true };
    },
    async conversationSyncChanges({ scope, since } = {}) {
      const scopeOwn = scope === 'local-origin';
      return { entries: convRowsFiltered(scopeOwn, since), more: false, seedDone: true };
    },
    async conversationSyncApply(body) {
      localApplies.push({ body, headers: {} });
      return { applied: 0, vector: {} };
    },
  };
  return { ctmId, brainOriginId, convId, memda, memdaCalls, localApplies, db };
}

function hubRoleFor(primary) {
  return { currentMachineResponsibilities: () => ({ 'memory-home': { name: 'memory-home', assigneeInstanceId: primary } }) };
}

/** The owner fixture: the durable binding with the real uniqueness/conflict rule. */
function ownerFixture() {
  const rows = new Map();
  const byOrigin = new Set();
  return {
    rows,
    async hubRoleStoreMutate(op, args = {}) {
      const key = `${args.poolId}|${args.domain}|${args.sourceInstanceId}`;
      const originKey = `${args.poolId}|${args.domain}|${args.originInstanceId}`;
      if (op === 'originRead') return { binding: rows.get(key) || null };
      if (op !== 'originBind') throw Object.assign(new Error('unknown_op'), { code: 'unknown_op' });
      const existing = rows.get(key);
      if (existing) {
        if (existing.originInstanceId !== args.originInstanceId) {
          throw Object.assign(new Error('population_origin_binding_conflict'), { code: 'POPULATION_ORIGIN_BINDING_CONFLICT', status: 409 });
        }
        return { binding: existing, replayed: true };
      }
      if (byOrigin.has(originKey)) throw Object.assign(new Error('population_origin_binding_conflict'), { code: 'POPULATION_ORIGIN_BINDING_CONFLICT', status: 409 });
      const binding = { poolId: args.poolId, domain: args.domain, sourceInstanceId: args.sourceInstanceId, originInstanceId: args.originInstanceId };
      rows.set(key, binding);
      byOrigin.add(originKey);
      return { binding, replayed: false };
    },
  };
}

function runtimeFor({ self, roots, admitted = [], acknowledged = [PRIMARY], digest = DIGEST }) {
  const state = { digest, admitted: admitted.slice(), acknowledged: acknowledged.slice() };
  return {
    state,
    snapshot: () => ({
      configured: true,
      self,
      poolId: POOL,
      roots: [PRIMARY, STANDBY],
      assignmentDigest: state.digest,
      admittedPeerIds: state.admitted.slice(),
      acknowledgedTargets: state.acknowledged.slice(),
    }),
    // A LEAF holds an EMPTY incoming-interest map by construction; the default fixture says so.
    isAdmittedPeer: (id) => state.admitted.includes(String(id)),
    admittedPeerIds: () => state.admitted.slice(),
  };
}

function rowsFor(origin, count, key = 'rowId', seqKey = 'seq', base = 0) {
  return Array.from({ length: count }, (_, index) => ({
    origin, [key]: `${origin}-${index + 1}`, [seqKey]: base + index + 1, table: 'memories',
  }));
}

function conversationRowsFor(origin, count, base = 0) {
  return Array.from({ length: count }, (_, index) => ({
    origin, stableKey: `k${index + 1}`, originSeq: base + index + 1, sessionId: 's1', deleted: 0, updatedAtMs: 1,
  }));
}

function makeLeaf({ index, receiver, runBulk = null, brainRows = null, convRows = [], admitted = [], acknowledged = [PRIMARY], self = null, roots = null, hubRole = null }) {
  const ctmId = `ctm-leaf-${index}`;
  const brainOriginId = `brain-leaf-${index}`;
  const box = localBox({
    ctmId,
    brainOriginId,
    brainRows: brainRows || rowsFor(brainOriginId, 1),
    convRows,
  });
  const runtime = runtimeFor({ self: self || ctmId, roots: roots || [PRIMARY, STANDBY], admitted, acknowledged });
  const owner = ownerFixture();
  const producer = createPopulationData({
    runtime: () => runtime,
    hubRole: () => hubRole || hubRoleFor(PRIMARY),
    originBinding: () => require('../lib/population-origin-binding'),
    db: { ...owner, ...box.db },
    memda: () => box.memda,
    machineRow: () => ({ instanceId: PRIMARY, url: 'http://primary.example', enabled: true }),
    runBulk,
    fetchImpl: receiver.fetchImpl,
    now: () => 1_700_000_000_000,
  });
  return { ctmId, brainOriginId, convId: box.convId, box, runtime, producer, owner };
}

function makePrimary({ brainRows = [], convRows = [], receiver, admitted = [], rows = {} }) {
  const box = localBox({ ctmId: PRIMARY, brainOriginId: PRIMARY_BRAIN, convOriginId: PRIMARY, brainRows, convRows });
  const runtime = runtimeFor({ self: PRIMARY, roots: [PRIMARY, STANDBY], admitted });
  const owner = ownerFixture();
  const producer = createPopulationData({
    runtime: () => runtime,
    hubRole: () => hubRoleFor(PRIMARY),
    originBinding: () => require('../lib/population-origin-binding'),
    db: { ...owner, ...box.db },
    memda: () => box.memda,
    // PRODUCTION SHAPE: the machines registry never lists this box itself, so a read for SELF is null
    // (fix A — the primary must still work).
    machineRow: (id) => (id === PRIMARY ? null : rows[id] || null),
    fetchImpl: receiver.fetchImpl,
    now: () => 1_700_000_000_000,
  });
  return { box, producer, owner };
}

function primaryRow() {
  return { instanceId: PRIMARY, url: 'http://primary.example', enabled: true };
}

test('the transport speaks the CLOSED scope vocabulary and refuses to guess one', async () => {
  const receiver = peerReceiver({ instanceId: PRIMARY, nativeId: PRIMARY_BRAIN, membershipHome: PRIMARY_BRAIN });
  const transport = createTransport({ fetchImpl: receiver.fetchImpl, selfInstanceId: 'ctm-leaf-0', peerHeadersFor: () => ({}) });
  // The scope is REQUIRED: a missing one never becomes a default, and a domain value is not a scope.
  const missing = await transport.getVector({ row: primaryRow(), domain: 'brain', query: { originInstanceId: 'brain-x' }, assignmentDigest: DIGEST });
  assert.equal(missing.code, 'population_scope_required');
  const domainAsScope = await transport.getVector({ row: primaryRow(), domain: 'brain', scope: 'brain', query: { originInstanceId: 'brain-x' }, assignmentDigest: DIGEST });
  assert.equal(domainAsScope.code, 'population_scope_invalid');
  assert.equal(receiver.requests.length, 0, 'a refused scope is never dialled');
  const ok = await transport.getVector({ row: primaryRow(), domain: 'brain', scope: 'own-origin', query: { originInstanceId: 'brain-x' }, assignmentDigest: DIGEST });
  assert.equal(ok.ok, true);
  assert.equal(receiver.requests[0].scope, 'own-origin');
  assert.equal(receiver.requests[0].digest, DIGEST, 'the ORIGINAL assignment digest travels on every request');
  // ...and the POST side refuses it the same way, before any body leaves.
  const post = await transport.postApply({ row: primaryRow(), domain: 'conversation', scope: 'replica-ish', body: { sourceInstanceId: 'x', entries: [] }, assignmentDigest: DIGEST });
  assert.equal(post.code, 'population_scope_invalid');
  assert.equal(receiver.requests.length, 1);
});

test('a LEAF with an EMPTY incoming admission map still uploads on a current primary ACK', async () => {
  const receiver = peerReceiver({ instanceId: PRIMARY, nativeId: PRIMARY_BRAIN, membershipHome: PRIMARY_BRAIN });
  const leaf = makeLeaf({ index: 1, receiver, admitted: [] }); // <- isAdmittedPeer(primary) === false
  assert.equal(leaf.runtime.isAdmittedPeer(PRIMARY), false);
  const result = await leaf.producer.tick();
  assert.equal(result.ok, true, JSON.stringify(result));
  const uploads = receiver.requests.filter((request) => request.pathname === '/api/sync/brain/v2/apply');
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].scope, 'own-origin');
  assert.equal(uploads[0].body.sourceInstanceId, leaf.brainOriginId);
  assert.equal(uploads[0].caller, leaf.ctmId, 'the authenticated CTM identity travels in the header');
});

test('without a CURRENT primary ACK the leaf dials nothing at all', async () => {
  const receiver = peerReceiver({ instanceId: PRIMARY, nativeId: PRIMARY_BRAIN, membershipHome: PRIMARY_BRAIN });
  const leaf = makeLeaf({ index: 2, receiver, acknowledged: [] });
  const result = await leaf.producer.tick();
  assert.equal(result.results.brain.code, 'population_primary_ack_required');
  assert.equal(receiver.requests.length, 0);
});

test('the cursor is the TARGET own-key sequence — local VV 5 / primary 0 resends 1..5, then converges', async () => {
  const receiver = peerReceiver({ instanceId: PRIMARY, nativeId: PRIMARY_BRAIN, membershipHome: PRIMARY_BRAIN });
  const brainRows = rowsFor('brain-leaf-3', 5); // local rows 1..5, local VV = 5
  const leaf = makeLeaf({ index: 3, receiver, brainRows });
  const first = await leaf.producer.tick();
  assert.equal(first.ok, true, JSON.stringify(first));
  const sent = receiver.requests.filter((request) => request.pathname === '/api/sync/brain/v2/apply')[0].body.entries;
  assert.deepEqual(sent.map((entry) => entry.seq), [1, 2, 3, 4, 5], 'the primary had NOTHING, so ALL five rows are sent');
  assert.deepEqual(receiver.brainVector(), { 'brain-leaf-3': 5 });

  // (a) a second round converges: the target VV now says 5, so there is nothing to send.
  const appliesBefore = receiver.requests.filter((request) => request.pathname === '/api/sync/brain/v2/apply').length;
  const second = await leaf.producer.tick();
  assert.equal(second.ok, true);
  assert.equal(
    receiver.requests.filter((request) => request.pathname === '/api/sync/brain/v2/apply').length,
    appliesBefore,
    'ZERO new apply pages: the target VV already covers the rows',
  );

  // (b) the primary LOSES its data: the target VV is 0 again, so all five rows are resent.
  receiver.reset();
  const third = await leaf.producer.tick();
  assert.equal(third.ok, true);
  const resends = receiver.requests.filter((request) => request.pathname === '/api/sync/brain/v2/apply');
  assert.equal(resends.length, 2, 'exactly ONE new page');
  assert.deepEqual(resends[1].body.entries.map((entry) => entry.seq), [1, 2, 3, 4, 5], 'a lost primary is repaired from the TARGET state, never from a local VV');
});

test('a partially-missing primary resends ONLY the missing rows', async () => {
  const receiver = peerReceiver({ instanceId: PRIMARY, nativeId: PRIMARY_BRAIN, membershipHome: PRIMARY_BRAIN });
  const leaf = makeLeaf({ index: 4, receiver, brainRows: rowsFor('brain-leaf-4', 5) });
  await leaf.producer.tick();
  assert.deepEqual(receiver.brainVector(), { 'brain-leaf-4': 5 });
  // The primary now holds 1..3 only (4 and 5 were lost).
  receiver.reset();
  receiver.seed('brain-leaf-4', rowsFor('brain-leaf-4', 3));
  assert.deepEqual(receiver.brainVector(), { 'brain-leaf-4': 3 });
  const before = receiver.requests.filter((request) => request.pathname === '/api/sync/brain/v2/apply').length;
  await leaf.producer.tick();
  const pages = receiver.requests.filter((request) => request.pathname === '/api/sync/brain/v2/apply');
  assert.equal(pages.length, before + 1);
  assert.deepEqual(pages[pages.length - 1].body.entries.map((entry) => entry.seq), [4, 5], 'only the ACTUAL missing rows are resent');
});

test('the primary feeds EVERY origin it holds — its own and its leaves\' — to the standby, in BOTH domains', async () => {
  const standby = peerReceiver({ instanceId: STANDBY, nativeId: STANDBY_BRAIN, replicaSourceNativeId: PRIMARY_BRAIN, membershipHome: PRIMARY_BRAIN });
  const rows = { [STANDBY]: { instanceId: STANDBY, url: 'http://standby.example', enabled: true } };
  const primary = makePrimary({
    receiver: standby,
    admitted: [STANDBY],
    // The primary's OWN store holds its own origin, plus the two origins its leaves already uploaded.
    brainRows: [...rowsFor(PRIMARY_BRAIN, 1), ...rowsFor('brain-leaf-a', 2), ...rowsFor('brain-leaf-b', 1)],
    convRows: [...conversationRowsFor(PRIMARY, 1), ...conversationRowsFor('ctm-leaf-a', 2), ...conversationRowsFor('ctm-leaf-b', 1)],
    rows,
  });
  const result = await primary.producer.tick();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.results.brain.ok, true);
  assert.equal(result.results.conversation.ok, true, JSON.stringify(result.results.conversation));
  const pages = standby.replicaPages.filter((page) => page.domain === 'brain');
  assert.ok(pages.length >= 1);
  const fedOrigins = [...new Set(pages.flatMap((page) => page.origins))].sort();
  assert.deepEqual(fedOrigins, ['brain-leaf-a', 'brain-leaf-b', 'brain-primary'], 'a scoped read would have dropped the leaves\' rows');
  assert.deepEqual(standby.brainVector(), { 'brain-leaf-a': 2, 'brain-leaf-b': 1, 'brain-primary': 1 });
  // The CONVERSATION domain is fed the same way, each entry keeping its ORIGINAL CTM origin.
  const convPages = standby.replicaPages.filter((page) => page.domain === 'conversation');
  const fedConvOrigins = [...new Set(convPages.flatMap((page) => page.origins))].sort();
  assert.deepEqual(fedConvOrigins, ['ctm-leaf-a', 'ctm-leaf-b', 'ctm-primary']);
  assert.deepEqual(standby.conversationVector(), { 'ctm-leaf-a': 2, 'ctm-leaf-b': 1, 'ctm-primary': 1 });
  assert.ok(standby.requests.every((request) => request.scope === 'replica'), 'the replica direction declares the replica scope');
  assert.equal(standby.requests[0].caller, PRIMARY, 'the primary identifies itself on the wire');
});

test('populationMore tracks the ACTUAL paging and a caught-up feed still sends ONE empty checkpoint', async () => {
  const standby = peerReceiver({ instanceId: STANDBY, nativeId: STANDBY_BRAIN, replicaSourceNativeId: PRIMARY_BRAIN, membershipHome: PRIMARY_BRAIN });
  const rows = { [STANDBY]: { instanceId: STANDBY, url: 'http://standby.example', enabled: true } };
  const primary = makePrimary({ receiver: standby, admitted: [STANDBY], brainRows: rowsFor(PRIMARY_BRAIN, 3), rows });
  await primary.producer.tick();
  const firstRound = standby.replicaPages.filter((page) => page.domain === 'brain');
  assert.equal(firstRound.length, 2, 'one data page + one checkpoint');
  assert.equal(firstRound[0].entries, 3);
  assert.equal(firstRound[0].populationMore, false, 'the data page is the LAST outstanding one');
  assert.equal(firstRound[1].entries, 0, 'the closing checkpoint is EMPTY');
  assert.equal(firstRound[1].populationMore, false);
  // A second round is already caught up: the ONLY page is the checkpoint, and it is not a data page.
  await primary.producer.tick();
  const secondRound = standby.replicaPages.filter((page) => page.domain === 'brain').slice(2);
  assert.equal(secondRound.length, 1);
  assert.equal(secondRound[0].entries, 0);
  assert.equal(secondRound[0].populationMore, false);
});

test('the sticky home claim is the X-CTM-Memory-Sync-Home HEADER, sent after the primary identity is verified', async () => {
  const receiver = peerReceiver({ instanceId: PRIMARY, nativeId: PRIMARY_BRAIN, membershipHome: PRIMARY_BRAIN });
  const leaf = makeLeaf({ index: 5, receiver });
  await leaf.producer.tick();
  assert.equal(leaf.box.localApplies.length, 1);
  const claim = leaf.box.localApplies[0];
  assert.equal(claim.headers[HOME_HEADER], PRIMARY_BRAIN, 'the claim is the HEADER the Memda apply route reads');
  assert.equal(claim.body.memberOf, undefined, 'a body field would be ignored by the real route');
  assert.deepEqual(claim.body, { sourceInstanceId: PRIMARY_BRAIN, entries: [], responseOriginInstanceId: PRIMARY_BRAIN });
  // The durable binding records the PRIMARY's CTM id -> its brain identity (learned, not guessed).
  assert.deepEqual(leaf.owner.rows.get(`${POOL}|brain|${PRIMARY}`), {
    poolId: POOL, domain: 'brain', sourceInstanceId: PRIMARY, originInstanceId: PRIMARY_BRAIN,
  });
});

test('a local membership naming a FOREIGN home refuses before any upload or local write', async () => {
  const receiver = peerReceiver({ instanceId: PRIMARY, nativeId: PRIMARY_BRAIN, membershipHome: PRIMARY_BRAIN });
  const leaf = makeLeaf({ index: 6, receiver });
  // The box's own Memda already records a home that is NOT the primary's brain id.
  leaf.box.memda.requestJson = ((original) => async (pathname, options) => {
    const res = await original(pathname, options);
    if (pathname.startsWith('/api/memda/sync/v2/vector')) res.json.membership = { homeInstanceId: 'brain-other-hub' };
    return res;
  })(leaf.box.memda.requestJson);
  const result = await leaf.producer.tick();
  assert.equal(result.results.brain.code, 'memory_home_migration_required');
  assert.equal(leaf.box.localApplies.length, 0, 'no local write for a foreign existing home');
  assert.equal(receiver.requests.filter((request) => request.method === 'POST').length, 0, 'and no upload');
});

test('a primary whose recorded identity CHANGED is a migration, never a silent re-home', async () => {
  const receiver = peerReceiver({ instanceId: PRIMARY, nativeId: PRIMARY_BRAIN, membershipHome: PRIMARY_BRAIN });
  const leaf = makeLeaf({ index: 7, receiver });
  await leaf.producer.tick(); // learns + binds the primary identity
  // Now the primary answers with a DIFFERENT native identity (a rebuilt hub): the durable binding wins.
  const moved = peerReceiver({ instanceId: PRIMARY, nativeId: 'brain-primary-rebuilt', membershipHome: 'brain-primary-rebuilt' });
  const stale = createPopulationData({
    runtime: () => leaf.runtime,
    hubRole: () => hubRoleFor(PRIMARY),
    originBinding: () => require('../lib/population-origin-binding'),
    db: { ...leaf.owner },
    memda: () => leaf.box.memda,
    machineRow: () => primaryRow(),
    fetchImpl: moved.fetchImpl,
    now: () => 1_700_000_000_000,
  });
  const result = await stale.tick();
  assert.equal(result.results.brain.code, 'memory_home_migration_required');
  assert.equal(moved.requests.filter((request) => request.method === 'POST').length, 0);
});

test('production resolves the ONE shared bulk scheduler for outgoing applies', async () => {
  const receiver = peerReceiver({ instanceId: PRIMARY, nativeId: PRIMARY_BRAIN, membershipHome: PRIMARY_BRAIN });
  const before = bulkBudget.snapshot().counters.admitted;
  // NOTE: no runBulk is injected here — production shape.
  const transport = createTransport({ fetchImpl: receiver.fetchImpl, selfInstanceId: 'ctm-leaf-8', peerHeadersFor: () => ({}) });
  const sent = await transport.postApply({
    row: primaryRow(),
    scope: 'own-origin',
    domain: 'brain',
    assignmentDigest: DIGEST,
    body: { sourceInstanceId: 'brain-x', responseOriginInstanceId: 'brain-x', entries: [{ origin: 'brain-x', rowId: 'r1', seq: 1 }] },
  });
  assert.equal(sent.ok, true);
  assert.ok(bulkBudget.snapshot().counters.admitted > before, 'the shared singleton admitted the page');
});

test('an offline extra comes ONLY from the ONE canonical cached hub OBJECT (`configured === true` + `historyMode === offline`), never a raw boolean or permissive default', async () => {
  const standby = peerReceiver({ instanceId: STANDBY, nativeId: STANDBY_BRAIN, replicaSourceNativeId: PRIMARY_BRAIN, membershipHome: PRIMARY_BRAIN });
  const rows = {
    [STANDBY]: { instanceId: STANDBY, url: 'http://standby.example', enabled: true },
    // canonical manifest block, explicitly configured + offline
    'ctm-offline': { instanceId: 'ctm-offline', url: 'http://offline.example', enabled: true, hub: { configured: true, historyMode: 'offline' } },
    // explicit offline data choice with the hub ROLE disabled: still a recipient (the data choice is
    // independent of the role)
    'ctm-offline-roleless': { instanceId: 'ctm-offline-roleless', url: 'http://roleless.example', enabled: true, manifestHub: { configured: true, enabled: false, historyMode: 'offline' } },
    // configured hub, but only on-demand: NOT a recipient
    'ctm-ondemand': { instanceId: 'ctm-ondemand', url: 'http://ondemand.example', enabled: true, hub: { configured: true, enabled: true, historyMode: 'on-demand' } },
    // NO explicit consent: NOT a recipient, whatever the row's own historyMode says
    'ctm-raw': { instanceId: 'ctm-raw', url: 'http://raw.example', enabled: true, hub: true, historyMode: 'offline' },
    'ctm-unconfigured': { instanceId: 'ctm-unconfigured', url: 'http://unconfigured.example', enabled: true, hub: { historyMode: 'offline' } },
    'ctm-truthy': { instanceId: 'ctm-truthy', url: 'http://truthy.example', enabled: true, hub: 'yes', historyMode: 'offline' },
    // a DISABLED registration row is not a recipient even with explicit consent
    'ctm-disabled-row': { instanceId: 'ctm-disabled-row', url: 'http://disabled.example', enabled: false, hub: { configured: true, historyMode: 'offline' } },
  };
  const primary = makePrimary({
    receiver: standby,
    admitted: Object.keys(rows),
    brainRows: rowsFor(PRIMARY_BRAIN, 1),
    rows,
  });
  await primary.producer.tick();
  const snapshot = primary.producer.snapshot();
  assert.deepEqual(snapshot.defaultReplicaTargets, [STANDBY]);
  assert.deepEqual(snapshot.extraOfflineReplicas.sort(), ['ctm-offline', 'ctm-offline-roleless']);
  assert.equal(snapshot.counts.extraOfflineReplicas, 2, 'each extra is counted separately');
});

test('the CONVERSATION own-origin page declares the AUTHENTICATED CTM id and survives a real selector read', async () => {
  const receiver = peerReceiver({ instanceId: PRIMARY, nativeId: PRIMARY_BRAIN, membershipHome: PRIMARY_BRAIN });
  const leaf = makeLeaf({ index: 9, receiver, brainRows: rowsFor('brain-leaf-9', 1), convRows: conversationRowsFor('ctm-leaf-9', 2) });
  const result = await leaf.producer.tick();
  assert.equal(result.ok, true, JSON.stringify(result));
  const applies = receiver.requests.filter((request) => request.pathname === '/api/sync/conversation/v2/apply');
  assert.equal(applies.length, 1);
  assert.equal(applies[0].scope, 'own-origin');
  assert.equal(applies[0].body.sourceInstanceId, leaf.ctmId);
  assert.deepEqual(applies[0].body.entries.map((entry) => entry.originSeq), [1, 2]);
  assert.deepEqual(receiver.conversationVector(), { 'ctm-leaf-9': 2 });
  const read = receiver.requests.find((request) => request.pathname === '/api/sync/conversation/v2/vector');
  assert.equal(read.query, `originInstanceId=${leaf.ctmId}`);
});

test('N = 1, 2, 3, 10, 100 boxes each upload once in BOTH domains — O(N) encoded bytes, one own key per ACK', async () => {
  for (const n of [1, 2, 3, 10, 100]) {
    const receiver = peerReceiver({ instanceId: PRIMARY, nativeId: PRIMARY_BRAIN, membershipHome: PRIMARY_BRAIN });
    const leaves = Array.from({ length: n }, (_, index) => makeLeaf({
      index,
      receiver,
      convRows: conversationRowsFor(`ctm-leaf-${index}`, 1),
    }));
    let totalBytes = 0;
    for (const leaf of leaves) {
      const result = await leaf.producer.tick();
      assert.equal(result.ok, true, `leaf ${leaf.ctmId}: ${JSON.stringify(result)}`);
      // BOTH domains must be successful and caught up — not the brain domain alone.
      assert.equal(result.results.brain.ok, true, `leaf ${leaf.ctmId}: ${JSON.stringify(result.results.brain)}`);
      assert.equal(result.results.conversation.ok, true, `leaf ${leaf.ctmId}: ${JSON.stringify(result.results.conversation)}`);
      totalBytes += leaf.producer.snapshot().counts.ownUploadBytes;
      const own = receiver.requests.filter((request) => request.pathname === '/api/sync/brain/v2/apply' && request.body.sourceInstanceId === leaf.brainOriginId);
      assert.equal(own.length, 1, 'one own-origin page per box');
      const ownConv = receiver.requests.filter((request) => request.pathname === '/api/sync/conversation/v2/apply' && request.body.sourceInstanceId === leaf.ctmId);
      assert.equal(ownConv.length, 1, 'one own-origin conversation page per box');
      assert.equal(ownConv[0].scope, 'own-origin');
      assert.equal(ownConv[0].caller, leaf.ctmId, 'the conversation page declares the AUTHENTICATED CTM id');
      assert.equal(leaf.producer.snapshot().ownUpload.brain.caughtUp, true);
      assert.equal(leaf.producer.snapshot().ownUpload.conversation.caughtUp, true);
    }
    assert.deepEqual(
      receiver.requests.filter((request) => request.pathname.startsWith('/api/sync/brain/v2/apply')).every((request) => request.scope === 'own-origin'),
      true,
      `N=${n}: only own-origin pages reach the primary`,
    );
    assert.deepEqual(
      receiver.requests.filter((request) => request.pathname.startsWith('/api/sync/conversation/v2/apply')).every((request) => request.scope === 'own-origin'),
      true,
      `N=${n}: only own-origin conversation pages reach the primary`,
    );
    assert.ok(totalBytes <= n * 4096, `N=${n}: own-upload bytes stay linear (got ${totalBytes})`);
  }
});

test('a repeated UNCHANGED tick writes ZERO further apply pages', async () => {
  const receiver = peerReceiver({ instanceId: PRIMARY, nativeId: PRIMARY_BRAIN, membershipHome: PRIMARY_BRAIN });
  const leaf = makeLeaf({ index: 11, receiver });
  await leaf.producer.tick();
  const after = receiver.requests.filter((request) => request.method === 'POST').length;
  const second = await leaf.producer.tick();
  assert.equal(second.ok, true);
  assert.equal(receiver.requests.filter((request) => request.method === 'POST').length, after);
});

test('a malformed ACK advances NOTHING, and a failed POST does not advance either', async () => {
  const badAck = createPopulationData({
    runtime: () => runtimeFor({ self: 'ctm-leaf-12' }),
    hubRole: () => hubRoleFor(PRIMARY),
    originBinding: () => require('../lib/population-origin-binding'),
    db: { ...ownerFixture() },
    memda: () => localBox({ ctmId: 'ctm-leaf-12', brainOriginId: 'brain-leaf-12', brainRows: rowsFor('brain-leaf-12', 1) }).memda,
    machineRow: () => primaryRow(),
    fetchImpl: async (url) => (String(url).includes('/apply')
      ? jsonReply({ ok: true, applied: 1, vector: { 'brain-leaf-12': 1, 'brain-other': 9 } })
      : jsonReply({ ok: true, instanceId: PRIMARY_BRAIN, vector: { 'brain-leaf-12': 0 }, membership: { homeInstanceId: PRIMARY_BRAIN }, clockSeedDone: true })),
  });
  const malformed = await badAck.tick();
  assert.equal(malformed.results.brain.code, 'population_response_invalid');
  assert.equal(badAck.snapshot().ownUpload.brain.caughtUp, false);

  let attempts = 0;
  const failing = createPopulationData({
    runtime: () => runtimeFor({ self: 'ctm-leaf-13' }),
    hubRole: () => hubRoleFor(PRIMARY),
    originBinding: () => require('../lib/population-origin-binding'),
    db: { ...ownerFixture() },
    memda: () => localBox({ ctmId: 'ctm-leaf-13', brainOriginId: 'brain-leaf-13', brainRows: rowsFor('brain-leaf-13', 1) }).memda,
    machineRow: () => primaryRow(),
    fetchImpl: async (url) => {
      if (String(url).includes('/apply')) { attempts += 1; return jsonReply({ error: 'boom' }, { status: 500 }); }
      return jsonReply({ ok: true, instanceId: PRIMARY_BRAIN, vector: { 'brain-leaf-13': 0 }, membership: { homeInstanceId: PRIMARY_BRAIN }, clockSeedDone: true });
    },
  });
  const failed = await failing.tick();
  assert.equal(failed.results.brain.ok, false);
  assert.equal(attempts, 1, 'a failed POST is never retried against a second candidate URL');
  assert.equal(failing.snapshot().ownUpload.brain.caughtUp, false);
});

test('a digest change while an await is in flight stops the NEXT dispatch', async () => {
  const runtime = runtimeFor({ self: 'ctm-leaf-14' });
  let applies = 0;
  const producer = createPopulationData({
    runtime: () => runtime,
    hubRole: () => hubRoleFor(PRIMARY),
    originBinding: () => require('../lib/population-origin-binding'),
    db: { ...ownerFixture() },
    memda: () => localBox({ ctmId: 'ctm-leaf-14', brainOriginId: 'brain-leaf-14', brainRows: rowsFor('brain-leaf-14', 1) }).memda,
    machineRow: () => primaryRow(),
    fetchImpl: async (url) => {
      if (String(url).includes('/apply')) {
        applies += 1;
        runtime.state.digest = 'c'.repeat(64);
        return jsonReply({ ok: true, applied: 1, vector: { 'brain-leaf-14': 1 } });
      }
      return jsonReply({ ok: true, instanceId: PRIMARY_BRAIN, vector: { 'brain-leaf-14': 0 }, membership: { homeInstanceId: PRIMARY_BRAIN }, clockSeedDone: true });
    },
  });
  const result = await producer.tick();
  assert.equal(result.results.brain.code, 'population_configuration_changed');
  assert.equal(applies, 1);
  assert.equal(producer.snapshot().ownUpload.brain.caughtUp, false);
});

test('stop() fences the producer and start() re-enables it explicitly', async () => {
  const receiver = peerReceiver({ instanceId: PRIMARY, nativeId: PRIMARY_BRAIN, membershipHome: PRIMARY_BRAIN });
  const leaf = makeLeaf({ index: 15, receiver });
  leaf.producer.stop();
  const stopped = await leaf.producer.tick();
  assert.equal(stopped.code, 'population_cancelled');
  assert.equal(receiver.requests.length, 0);
  leaf.producer.start();
  const again = await leaf.producer.tick();
  assert.equal(again.ok, true);
  assert.ok(receiver.requests.length > 0);
});

test('a redirect and a wrong-brand reply are refused without a second candidate dial', async () => {
  const cases = [
    { reply: () => jsonReply({}, { status: 302 }), code: 'population_redirect_refused' },
    { reply: () => jsonReply({ ok: true, instanceId: PRIMARY_BRAIN, vector: {}, clockSeedDone: true }, { brand: 'other-brand' }), code: 'storage_brand_mismatch' },
  ];
  for (const item of cases) {
    let calls = 0;
    const producer = createPopulationData({
      runtime: () => runtimeFor({ self: 'ctm-leaf-16' }),
      hubRole: () => hubRoleFor(PRIMARY),
      originBinding: () => require('../lib/population-origin-binding'),
      db: { ...ownerFixture() },
      memda: () => localBox({ ctmId: 'ctm-leaf-16', brainOriginId: 'brain-leaf-16' }).memda,
      machineRow: () => ({ instanceId: PRIMARY, url: 'http://primary.example', urls: ['http://primary.example', 'http://second.example'], enabled: true }),
      fetchImpl: async () => { calls += 1; return item.reply(); },
    });
    const result = await producer.tick();
    assert.equal(result.results.brain.code, item.code);
    assert.equal(calls, 1, `${item.code}: no retry against another candidate URL`);
  }
});

test('noteReplicaApplied is digest-fenced, and readiness needs real proofs — never an ACK alone', async () => {
  const receiver = peerReceiver({ instanceId: PRIMARY, nativeId: PRIMARY_BRAIN, membershipHome: PRIMARY_BRAIN });
  const leaf = makeLeaf({ index: 17, receiver, brainRows: rowsFor('brain-leaf-17', 1), convRows: conversationRowsFor('ctm-leaf-17', 1) });
  // A current primary ACK exists from the start — it is NOT readiness by itself (fix: proofs are read).
  assert.equal(leaf.producer.snapshot().ready, false);
  assert.equal(leaf.producer.noteReplicaApplied({ domain: 'brain', assignmentDigest: 'f'.repeat(64), complete: true }).code, 'population_configuration_changed');
  assert.equal(leaf.producer.snapshot().ready, false);
  await leaf.producer.tick();
  // After a successful tick an ON-DEMAND leaf is ready on its own proofs (fix B): no replica marker of
  // its own exists, and none is required of it.
  assert.equal(leaf.producer.snapshot().ready, true);
  assert.equal(leaf.producer.snapshot().replication.brain.complete, false);
  leaf.producer.configure({ now: () => 1 });
  assert.equal(leaf.producer.snapshot().ready, false, 'a configuration edit invalidates the prior readiness');
});

test('the existing brain-sync kill switch is honoured in the configured path too', async () => {
  const receiver = peerReceiver({ instanceId: PRIMARY, nativeId: PRIMARY_BRAIN, membershipHome: PRIMARY_BRAIN });
  const leaf = makeLeaf({ index: 18, receiver });
  const off = await leaf.producer.tick({ env: { CTM_SYNC_BRAIN_ENABLED: '0' } });
  assert.equal(off.declined, 'brain_sync_disabled');
  assert.equal(receiver.requests.length, 0);
  const on = await leaf.producer.tick({ env: { CTM_SYNC_BRAIN_ENABLED: '1' } });
  assert.equal(on.ok, true);
  assert.ok(receiver.requests.length > 0);
});

test('a PRIMARY works with NO registry row for SELF (production excludes self) and still feeds the standby', async () => {
  const standby = peerReceiver({ instanceId: STANDBY, nativeId: STANDBY_BRAIN, replicaSourceNativeId: PRIMARY_BRAIN, membershipHome: PRIMARY_BRAIN });
  const rows = { [STANDBY]: { instanceId: STANDBY, url: 'http://standby.example', enabled: true } };
  // `machineRow(PRIMARY)` is null (see makePrimary) — the OLD code demanded an enabled row for the
  // primary and refused `population_setup_required` on every real hub.
  const primary = makePrimary({ receiver: standby, admitted: [STANDBY], brainRows: rowsFor(PRIMARY_BRAIN, 2), rows });
  const result = await primary.producer.tick();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.role, 'primary');
  assert.equal(result.results.brain.role, 'primary');
  assert.ok(standby.replicaPages.length >= 1, 'the standby was fed without any self row');
  assert.equal(primary.producer.snapshot().ownUpload.brain.homeVerified, true);
});

test('an on-demand LEAF is ready on its own proofs alone; a STANDBY needs the actual replica markers', async () => {
  const receiver = peerReceiver({ instanceId: PRIMARY, nativeId: PRIMARY_BRAIN, membershipHome: PRIMARY_BRAIN });
  const leaf = makeLeaf({ index: 30, receiver, brainRows: rowsFor('brain-leaf-30', 1), convRows: conversationRowsFor('ctm-leaf-30', 1) });
  await leaf.producer.tick();
  const snapshot = leaf.producer.snapshot();
  assert.equal(snapshot.replication.brain.complete, false, 'no replica marker exists for an ordinary leaf');
  assert.equal(snapshot.ready, true, 'an on-demand leaf is ready without replica markers');
  assert.equal(snapshot.readyReason, 'per_node_verified');
  assert.equal(snapshot.readyDigest, DIGEST);

  // A node whose own configured role says `historyMode: 'offline'` IS a replica holder: markers required.
  const holder = makeLeaf({
    index: 31,
    receiver,
    brainRows: rowsFor('brain-leaf-31', 1),
    convRows: conversationRowsFor('ctm-leaf-31', 1),
    hubRole: { currentHubRole: () => ({ configured: true, enabled: false, historyMode: 'offline' }), currentMachineResponsibilities: () => ({ 'memory-home': { name: 'memory-home', assigneeInstanceId: PRIMARY } }) },
  });
  await holder.producer.tick();
  assert.equal(holder.producer.snapshot().ready, false, 'an offline replica holder waits for its markers');
  assert.equal(holder.producer.snapshot().readyReason, 'replica_catching_up');
  holder.producer.noteReplicaApplied({ domain: 'brain', assignmentDigest: DIGEST, complete: true });
  holder.producer.noteReplicaApplied({ domain: 'conversation', assignmentDigest: DIGEST, complete: true });
  assert.equal(holder.producer.snapshot().ready, true, 'and the hub ROLE being disabled does not matter');

  // The explicit assignment standby is a replica holder even with no offline role at all.
  const standby = makeLeaf({
    index: 32,
    receiver,
    self: STANDBY,
    roots: [PRIMARY, STANDBY],
    brainRows: rowsFor('brain-leaf-32', 1),
    convRows: conversationRowsFor('ctm-leaf-32', 1),
  });
  await standby.producer.tick();
  assert.equal(standby.producer.snapshot().ready, false, 'the standby waits for the feed markers');
});

test('a moved digest, a lost ACK and a stop each make the NEXT snapshot unready — with no fabricated freshness', async () => {
  const receiver = peerReceiver({ instanceId: PRIMARY, nativeId: PRIMARY_BRAIN, membershipHome: PRIMARY_BRAIN });
  const leaf = makeLeaf({ index: 33, receiver, brainRows: rowsFor('brain-leaf-33', 1), convRows: conversationRowsFor('ctm-leaf-33', 1) });
  assert.equal(leaf.producer.snapshot().observedAt, 0, 'no proof has been taken yet');
  await leaf.producer.tick();
  assert.equal(leaf.producer.snapshot().ready, true);
  const stamp = leaf.producer.snapshot().observedAt;
  assert.ok(stamp > 0, 'the stamp is the actual successful read');

  // (a) the assignment moves WITHOUT a configure(): the old proof is not republished at the new digest.
  leaf.runtime.state.digest = 'd'.repeat(64);
  const moved = leaf.producer.snapshot();
  assert.equal(moved.ready, false);
  assert.equal(moved.readyDigest, null);
  assert.equal(moved.observedAt, stamp, 'the stamp is not refreshed by a mere read');
  leaf.runtime.state.digest = DIGEST;

  // (b) the acknowledgement is gone: readiness must drop immediately.
  leaf.runtime.state.acknowledged = [];
  assert.equal(leaf.producer.snapshot().ready, false);
  assert.equal(leaf.producer.snapshot().readyReason, 'primary_ack_lost');
  leaf.runtime.state.acknowledged = [PRIMARY];

  // (c) stop(): readiness is false and stays false until a new successful tick.
  leaf.producer.stop();
  assert.equal(leaf.producer.snapshot().ready, false);
  assert.equal(leaf.producer.snapshot().stopped, true);
  leaf.producer.start();
  assert.equal(leaf.producer.snapshot().ready, false, 'start() alone proves nothing');
  await leaf.producer.tick();
  assert.equal(leaf.producer.snapshot().ready, true);
});

test('an ACK revoked while the primary read is in flight produces ZERO claim and ZERO upload', async () => {
  const receiver = peerReceiver({ instanceId: PRIMARY, nativeId: PRIMARY_BRAIN, membershipHome: PRIMARY_BRAIN });
  const leaf = makeLeaf({ index: 34, receiver });
  // The GET itself revokes the acknowledgement (a live runtime revocation during the await).
  const innerFetch = receiver.fetchImpl;
  const revokingFetch = async (url, options) => {
    const res = await innerFetch(url, options);
    if (!String(url).includes('/apply')) leaf.runtime.state.acknowledged = [];
    return res;
  };
  const producer = createPopulationData({
    runtime: () => leaf.runtime,
    hubRole: () => hubRoleFor(PRIMARY),
    originBinding: () => require('../lib/population-origin-binding'),
    db: { ...leaf.owner, ...leaf.box.db },
    memda: () => leaf.box.memda,
    machineRow: () => primaryRow(),
    fetchImpl: revokingFetch,
  });
  const result = await producer.tick();
  assert.equal(result.results.brain.code, 'population_primary_ack_required');
  assert.equal(leaf.box.localApplies.length, 0, 'no home claim after the revocation');
  assert.equal(receiver.requests.filter((request) => request.method === 'POST').length, 0, 'and no upload');
});

test('a dropped replica ACK is refused — no cursor move, no false checkpoint, no data loss', async () => {
  const base = { instanceId: STANDBY, nativeId: STANDBY_BRAIN, replicaSourceNativeId: PRIMARY_BRAIN, membershipHome: PRIMARY_BRAIN };
  const rows = { [STANDBY]: { instanceId: STANDBY, url: 'http://standby.example', enabled: true } };
  const dropped = peerReceiver({ ...base, ackOverride: () => ({}) });
  const first = makePrimary({ receiver: dropped, admitted: [STANDBY], brainRows: rowsFor(PRIMARY_BRAIN, 2), rows });
  const refused = await first.producer.tick();
  const brainFeed = refused.results.brain.replicaFeeds[0];
  assert.equal(brainFeed.ok, false);
  assert.equal(brainFeed.code, 'population_response_invalid');
  assert.equal(brainFeed.reason, 'ack_lagging', 'the ACK did not cover the entries this page sent');
  // The checkpoint must NOT be a `populationMore:false` "we are done" claim.
  assert.equal(dropped.replicaPages.filter((page) => page.domain === 'brain').some((page) => page.populationMore === false && page.entries === 0), false);
  // Nothing is lost: a healthy ACK on the next tick still delivers the rows.
  const healthy = peerReceiver(base);
  const second = makePrimary({ receiver: healthy, admitted: [STANDBY], brainRows: rowsFor(PRIMARY_BRAIN, 2), rows });
  const ok = await second.producer.tick();
  assert.equal(ok.results.brain.replicaFeeds[0].ok, true);
  assert.deepEqual(healthy.brainVector(), { 'brain-primary': 2 });

  // Malformed vectors are refused too: NaN, negative, a foreign origin id and an oversized one.
  for (const bad of [
    () => ({ 'brain-primary': 2, 'brain-other': NaN }),
    () => ({ 'brain-primary': -1 }),
    () => ({ ' brain-primary': 2 }),
    () => Object.fromEntries(Array.from({ length: 1025 }, (_, index) => [`brain-${index}`, 1])),
  ]) {
    const malformed = peerReceiver({ ...base, ackOverride: bad });
    const wrapped = makePrimary({ receiver: malformed, admitted: [STANDBY], brainRows: rowsFor(PRIMARY_BRAIN, 1), rows });
    const outcome = await wrapped.producer.tick();
    const feed = outcome.results.brain.replicaFeeds[0];
    assert.equal(feed.code, 'population_response_invalid', JSON.stringify(feed));
  }
});

test('the counters report the TRANSPORT\'s exact encoded bytes of every ACKed replica POST (both domains)', async () => {
  const standby = peerReceiver({ instanceId: STANDBY, nativeId: STANDBY_BRAIN, replicaSourceNativeId: PRIMARY_BRAIN, membershipHome: PRIMARY_BRAIN });
  const rows = { [STANDBY]: { instanceId: STANDBY, url: 'http://standby.example', enabled: true } };
  const primary = makePrimary({ receiver: standby, admitted: [STANDBY], brainRows: rowsFor(PRIMARY_BRAIN, 3), rows });
  await primary.producer.tick();
  // `replicaPages` is appended ONLY after the receive-side FRONT rules pass (status/brand/scope/digest/
  // replica-source), i.e. exactly the POSTs the standby answered 2xx — a 403/400 refusal is never
  // recorded, so a refused attempt can never inflate the expected total.
  const acked = standby.replicaPages;
  const expected = acked.reduce((sum, page) => sum + page.bytes, 0);
  const counts = primary.producer.snapshot().counts;
  assert.equal(counts.replicaBytes, expected, 'the counter is the sum of the ACTUAL encoded bytes of every ACKed replica POST');
  assert.ok(counts.replicaBytes > 0);
  // BOTH domains are covered: the brain data page + its checkpoint AND the conversation checkpoint.
  assert.deepEqual(acked.map((page) => page.domain), ['brain', 'brain', 'conversation']);
  const checkpoints = acked.filter((page) => page.entries === 0);
  assert.equal(checkpoints.length, 2, 'both closing checkpoints count');
  assert.equal(counts.replicaCheckpointBytes, checkpoints.reduce((sum, page) => sum + page.bytes, 0));
  assert.ok(counts.replicaCheckpointBytes > 0 && counts.replicaCheckpointBytes < counts.replicaBytes);
});

test('a REFUSED replica POST is never counted as ACKed — the transport exposes the attempt separately', async () => {
  const receiver = peerReceiver({
    instanceId: STANDBY, nativeId: STANDBY_BRAIN,
    replicaSourceNativeId: 'brain-other', replicaSourceCtmId: 'ctm-other', membershipHome: PRIMARY_BRAIN,
  });
  const transport = createTransport({ fetchImpl: receiver.fetchImpl, selfInstanceId: PRIMARY, peerHeadersFor: () => ({}) });
  const sent = await transport.postApply({
    row: { instanceId: STANDBY, url: 'http://standby.example', enabled: true },
    domain: 'brain', scope: 'replica', assignmentDigest: DIGEST,
    body: { v: 1, sourceInstanceId: PRIMARY_BRAIN, entries: [], populationMore: false },
  });
  assert.equal(sent.ok, false);
  assert.equal(sent.code, 'population_replica_source_invalid');
  const counters = transport.snapshot();
  assert.equal(counters.frames, 0, 'a refused POST is not an ACKed frame');
  assert.equal(counters.failedSends, 1, 'but the ATTEMPT is still exposed');
  assert.equal(counters.encodedAppBytes, 0, 'and it is never counted as accepted application bytes');

  // The PRODUCER obeys the same rule: nothing ACKed means nothing counted as replica bytes.
  const refusing = peerReceiver({
    instanceId: STANDBY, nativeId: STANDBY_BRAIN,
    replicaSourceNativeId: 'brain-other', replicaSourceCtmId: 'ctm-other', membershipHome: PRIMARY_BRAIN,
  });
  const rows = { [STANDBY]: { instanceId: STANDBY, url: 'http://standby.example', enabled: true } };
  const primary = makePrimary({ receiver: refusing, admitted: [STANDBY], brainRows: rowsFor(PRIMARY_BRAIN, 1), rows });
  await primary.producer.tick();
  assert.equal(refusing.replicaPages.length, 0);
  assert.equal(primary.producer.snapshot().counts.replicaBytes, 0, 'a refused send never pretends to be ACKed');
  assert.ok(primary.producer.snapshot().counts.refused > 0, 'the refusal is named in the counts');
});

// ---------------------------------------------------------------------------------------------
// The process counter AT the native HTTP boundary.
//
// The transport is a REAL wire boundary, so it notes the bytes it actually SUBMITS at the fetch call
// (after bulk admission, so a queued-then-aborted page counts nothing) and the bytes it actually
// READS off the wire (the streamed count, or the raw text's UTF-8 length) for EVERY consumed body,
// whatever the status. This is a SEPARATE fact from the producer's ACKed-byte counts: a 403 refusal
// is zero ACKed bytes and real submitted/read bytes. The payload is serialized exactly once.
// ---------------------------------------------------------------------------------------------
const peerWireTraffic = require('../lib/peer-wire-traffic');
const { readBoundedJson } = require('../lib/population-data-transport');

/** The counter's clock-independent totals (a snapshot's `observedAt` moves between calls). */
function trafficTotal() {
  const snapshot = peerWireTraffic.snapshot();
  return snapshot.peers.reduce((sum, peer) => sum + peer.jsonBytes, 0)
    + Math.max(0, Number(snapshot.overflow && snapshot.overflow.jsonBytes) || 0);
}

test('readBoundedJson exposes the ACTUAL bytes it read — the streamed count and the raw text UTF-8 length', async () => {
  const encoder = new TextEncoder();
  const chunks = ['{"ok":', 'true,"note":"café"}'];
  let index = 0;
  const streamed = {
    status: 200,
    headers: { get: () => null },
    body: {
      getReader: () => ({
        read: async () => (index < chunks.length ? { done: false, value: encoder.encode(chunks[index++]) } : { done: true }),
      }),
    },
  };
  const read = await readBoundedJson(streamed, 4096);
  assert.equal(read.ok, true);
  assert.equal(read.bytes, Buffer.byteLength(chunks.join(''), 'utf8'), 'the streamed count is the real byte count');

  const text = JSON.stringify({ ok: true, note: 'café ☕ naïve' });
  const plain = await readBoundedJson({ status: 200, headers: { get: () => null }, text: async () => text }, 4096);
  assert.equal(plain.ok, true);
  assert.equal(plain.bytes, Buffer.byteLength(text, 'utf8'), 'the text fallback counts UTF-8 bytes');
  assert.notEqual(plain.bytes, text.length, 'which is not the code-unit length');

  const refused = await readBoundedJson({ status: 200, headers: { get: () => null }, text: async () => text }, 4);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'population_response_too_large');
  assert.equal(refused.bytes, Buffer.byteLength(text, 'utf8'), 'an over-cap TEXT read still reports what it consumed');
});

// (Correction) "submitted-and-read" must hold on the FAILURE paths too: a read that ends in a refusal
// or a throw still delivered bytes, and the caller counts what the wire really delivered. Only a
// refusal taken BEFORE the body is touched is a true zero.
test('correction: every readBoundedJson failure path reports the bytes it actually consumed', async () => {
  const reader = (steps) => {
    let index = 0;
    return {
      getReader: () => ({
        read: async () => {
          const step = steps[index++];
          if (step === undefined) return { done: true };
          if (step instanceof Error) throw step;
          return { done: false, value: step };
        },
        cancel: async () => {},
      }),
    };
  };

  // (1) A declared content-length over the cap is refused WITHOUT reading: zero body bytes.
  const declared = await readBoundedJson({
    status: 200,
    headers: { get: (name) => (String(name).toLowerCase() === 'content-length' ? '9999' : null) },
    text: async () => 'x',
  }, 16);
  assert.equal(declared.code, 'population_response_too_large');
  assert.equal(declared.bytes, 0, 'a content-length refusal never touched the body');

  // (2) The chunk that crosses the cap is part of what arrived.
  const overCap = await readBoundedJson({ status: 200, headers: { get: () => null },
    body: reader([Buffer.alloc(10, 0x61), Buffer.alloc(10, 0x62)]) }, 15);
  assert.equal(overCap.code, 'population_response_too_large');
  assert.equal(overCap.bytes, 20, 'both chunks arrived before the abort — including the one that crossed');

  // (3) A mid-stream failure reports what had already arrived.
  const partial = await readBoundedJson({ status: 200, headers: { get: () => null },
    body: reader([Buffer.alloc(7, 0x61), new Error('socket reset')]) }, 1024);
  assert.equal(partial.code, 'population_transport_failed');
  assert.equal(partial.bytes, 7, 'the bytes that did arrive are known and reported');

  // (4) An unparseable body was fully consumed, so its length survives the parse failure.
  const notJson = await readBoundedJson({ status: 200, headers: { get: () => null }, text: async () => 'not json' }, 1024);
  assert.equal(notJson.code, 'population_response_invalid');
  assert.equal(notJson.bytes, 8, 'the text was delivered, whatever the parser makes of it');

  const streamedNotJson = await readBoundedJson({ status: 200, headers: { get: () => null },
    body: reader([Buffer.from('nope', 'utf8')]) }, 1024);
  assert.equal(streamedNotJson.code, 'population_response_invalid');
  assert.equal(streamedNotJson.bytes, 4, 'the streamed count survives the parse failure too');
});

test('a REFUSED 403 POST counts ZERO ACKed bytes but the REAL submitted and read bytes — and the payload is serialized ONCE', async () => {
  peerWireTraffic.resetForTests();
  const receiver = peerReceiver({
    instanceId: STANDBY, nativeId: STANDBY_BRAIN,
    replicaSourceNativeId: 'brain-other', replicaSourceCtmId: 'ctm-other', membershipHome: PRIMARY_BRAIN,
  });
  const transport = createTransport({ fetchImpl: receiver.fetchImpl, selfInstanceId: PRIMARY, peerHeadersFor: () => ({}) });
  const plain = { v: 1, sourceInstanceId: PRIMARY_BRAIN, entries: [], populationMore: false };
  let serializations = 0;
  const body = { ...plain, toJSON() { serializations += 1; return plain; } };

  const sent = await transport.postApply({
    row: { instanceId: STANDBY, url: 'http://standby.example', enabled: true },
    domain: 'brain', scope: 'replica', assignmentDigest: DIGEST, body,
  });
  assert.equal(sent.ok, false);
  assert.equal(sent.code, 'population_replica_source_invalid');
  assert.equal(serializations, 1, 'the payload is serialized exactly ONCE — the counter never re-encodes it');

  const row = peerWireTraffic.snapshot().peers.find((peer) => peer.peerId === STANDBY);
  assert.ok(row, 'the boundary counts the peer it actually dialled');
  assert.equal(row.byDomain['brain-replica'].sent.jsonBytes, Buffer.byteLength(JSON.stringify(plain), 'utf8'),
    'the exact body bytes SUBMITTED at the fetch call, counted even though the peer refused');
  assert.equal(row.byDomain['brain-replica'].sent.kinds.checkpoint, 1, 'an EMPTY page is the closing checkpoint');
  assert.equal(row.byDomain['brain-replica'].received.jsonBytes,
    Buffer.byteLength(JSON.stringify({ error: 'population_replica_source_invalid' }), 'utf8'),
    'the RAW response body actually read off the wire, not the declared content-length');

  // The transport's OWN counters keep their existing meaning: this exchange ACKed nothing.
  const counters = transport.snapshot();
  assert.equal(counters.frames, 0, 'a refused POST is not an ACKed frame');
  assert.equal(counters.failedSends, 1);
  assert.equal(counters.encodedAppBytes, 0, 'and it is never counted as accepted application bytes');

  // A page the bulk scheduler refuses BEFORE the fetch is submitted counts ZERO: nothing was dialled.
  const fetchesBefore = receiver.requests.length;
  const queuedTransport = createTransport({
    fetchImpl: receiver.fetchImpl,
    selfInstanceId: PRIMARY,
    peerHeadersFor: () => ({}),
    runBulk: async () => { throw Object.assign(new Error('queue full'), { code: 'bulk_queue_full' }); },
  });
  const queued = await queuedTransport.postApply({
    row: { instanceId: 'ctm-standby-queued', url: 'http://standby.example', enabled: true },
    domain: 'conversation', scope: 'own-origin', assignmentDigest: DIGEST,
    body: { sourceInstanceId: PRIMARY, entries: [{ stableKey: 'k1', originSeq: 1, origin: PRIMARY }] },
  });
  assert.equal(queued.ok, false);
  assert.equal(queued.code, 'bulk_queue_full');
  assert.equal(receiver.requests.length, fetchesBefore, 'a page refused admission never reaches fetch');
  assert.equal(
    peerWireTraffic.snapshot().peers.some((peer) => peer.peerId === 'ctm-standby-queued'),
    false,
    'and it counts nothing at all — not even the frame it never sent',
  );
});

test('own-origin pages are deltas, replica pages are fulls, an empty page is a checkpoint, and a GET is a bodyless control frame', async () => {
  peerWireTraffic.resetForTests();
  const receiver = peerReceiver({
    instanceId: PRIMARY, nativeId: PRIMARY_BRAIN,
    replicaSourceNativeId: PRIMARY_BRAIN, replicaSourceCtmId: PRIMARY, membershipHome: PRIMARY_BRAIN,
  });
  const transport = createTransport({ fetchImpl: receiver.fetchImpl, selfInstanceId: 'ctm-leaf-0', peerHeadersFor: () => ({}) });
  const row = { instanceId: PRIMARY, url: 'http://primary.example', enabled: true };

  const own = await transport.postApply({
    row,
    domain: 'brain',
    scope: 'own-origin',
    assignmentDigest: DIGEST,
    body: {
      v: 1,
      sourceInstanceId: PRIMARY_BRAIN,
      responseOriginInstanceId: PRIMARY_BRAIN,
      entries: [{ origin: PRIMARY_BRAIN, rowId: 'r1', seq: 1, table: 'memories' }],
    },
  });
  assert.equal(own.ok, true);
  const replica = await transport.postApply({
    row,
    domain: 'brain',
    scope: 'replica',
    assignmentDigest: DIGEST,
    body: { v: 1, sourceInstanceId: PRIMARY_BRAIN, entries: [{ origin: PRIMARY_BRAIN, rowId: 'r2', seq: 2 }], populationMore: false },
  });
  assert.equal(replica.ok, true);
  const checkpoint = await transport.postApply({
    row,
    domain: 'brain',
    scope: 'replica',
    assignmentDigest: DIGEST,
    body: { v: 1, sourceInstanceId: PRIMARY_BRAIN, entries: [], populationMore: false },
  });
  assert.equal(checkpoint.ok, true);

  const counted = peerWireTraffic.snapshot().peers.find((peer) => peer.peerId === PRIMARY);
  assert.deepEqual(counted.byDomain['brain-replica'].sent.kinds, {
    delta: 1, full: 1, checkpoint: 1, data: 0, elided: 0, resync: 0,
  }, 'the scope and the page shape decide the kind — never a re-parse of the body');
  assert.equal(counted.byDomain['conversation-replica'], undefined, 'a brain page never lands in the conversation domain');
  assert.equal(counted.byDomain['brain-replica'].received.frames, 3, 'each reply body was read exactly once');
  assert.ok(counted.byDomain['brain-replica'].received.jsonBytes > 0);

  // A GET vector read submits no body, so it is one explicit CONTROL frame with ZERO application
  // bytes — never a fabricated replica size.
  const read = await transport.getVector({
    row, domain: 'brain', scope: 'own-origin', query: null, assignmentDigest: DIGEST,
  });
  assert.equal(read.ok, true);
  const after = peerWireTraffic.snapshot().peers.find((peer) => peer.peerId === PRIMARY);
  assert.equal(after.byDomain.control.sent.jsonBytes, 0, 'a bodyless read submits zero application bytes');
  assert.equal(after.byDomain.control.sent.kinds.data, 1);
  assert.equal(after.byDomain.control.sent.frames, 1);
  assert.ok(after.byDomain.control.received.jsonBytes > 0, 'but its response bytes are real');
});

// ---------------------------------------------------------------------------------------------
// Correction: the CALLER'S PERMISSION, re-taken inside the transport's own send.
//
// `beforeDispatch({peerId, scope, domain, method})` -> `{ok:true}` | `{ok:false, code}` is consulted
// AFTER the shared bulk budget admitted the exchange and BEFORE anything is counted or dialled, for a
// GET control/vector read exactly as for an apply POST (including the closing checkpoint page). A page
// can wait in that queue indefinitely, so the permission is re-read at the LAST moment; a gate that
// refuses, throws or answers something other than the closed shape yields a NAMED refusal with zero
// fetch and zero counters — a gate is never read as permission. An omitted gate is the compatible
// no-op, which every older test in this file already proves.
// ---------------------------------------------------------------------------------------------
test('correction: a permission revoked WHILE the page waits in the bulk queue stops the dial — zero fetch, zero counters, the gate\'s own refusal', async () => {
  peerWireTraffic.resetForTests();
  const receiver = peerReceiver({ instanceId: STANDBY, nativeId: STANDBY_BRAIN, membershipHome: PRIMARY_BRAIN });
  let fetches = 0;
  const fetchImpl = async (url, options) => { fetches += 1; return receiver.fetchImpl(url, options); };
  let release = null;
  const admitted = new Promise((resolve) => { release = resolve; });
  let permitted = true;
  const facts = [];
  const transport = createTransport({
    fetchImpl,
    selfInstanceId: PRIMARY,
    peerHeadersFor: () => ({}),
    // A DEFERRED admission: while this is pending the page genuinely sits in the queue.
    runBulk: async (job, send) => { await admitted; return send(); },
    beforeDispatch: (seen) => {
      facts.push(seen);
      return permitted ? { ok: true } : { ok: false, code: 'population_cancelled' };
    },
  });
  const row = { instanceId: STANDBY, url: 'http://standby.example', enabled: true };
  const body = { v: 1, sourceInstanceId: PRIMARY_BRAIN, responseOriginInstanceId: PRIMARY_BRAIN, entries: [] };
  const pending = transport.postApply({ row, domain: 'brain', scope: 'own-origin', assignmentDigest: DIGEST, body });

  // The page is still QUEUED: the gate has not been consulted, and nothing has been dialled.
  assert.equal(facts.length, 0, 'the permission is taken AFTER the bulk admission, not before it');
  assert.equal(fetches, 0);

  permitted = false; // the permission is revoked while the page waits for its slot
  release();
  const res = await pending;

  assert.equal(res.ok, false);
  assert.equal(res.code, 'population_cancelled', 'the gate\'s OWN named refusal is the result');
  assert.deepEqual(facts, [{ peerId: STANDBY, scope: 'own-origin', domain: 'brain', method: 'POST' }],
    'the gate sees request IDENTITY only — no URL, no path, no body');
  assert.equal(fetches, 0, 'a revoked page never reaches fetch');
  assert.equal(trafficTotal(), 0, 'and it submits nothing and reads nothing');
  assert.equal(transport.snapshot().frames, 0);
  assert.equal(transport.snapshot().failedSends, 1, 'the refusal is still an exposed attempt');

  // The SAME transport, permitted: the positive path is unchanged.
  permitted = true;
  const second = await transport.postApply({ row, domain: 'brain', scope: 'own-origin', assignmentDigest: DIGEST, body });
  assert.equal(second.ok, true);
  assert.equal(fetches, 1, 'the admitted page dialled exactly once');
  assert.equal(transport.snapshot().frames, 1);
  const counted = peerWireTraffic.snapshot().peers.find((peer) => peer.peerId === STANDBY);
  assert.equal(counted.byDomain['brain-replica'].sent.jsonBytes, Buffer.byteLength(JSON.stringify(body), 'utf8'));
  assert.equal(counted.byDomain['brain-replica'].sent.kinds.checkpoint, 1);
  assert.ok(counted.byDomain['brain-replica'].received.jsonBytes > 0);
  assert.deepEqual(facts.at(-1), { peerId: STANDBY, scope: 'own-origin', domain: 'brain', method: 'POST' });
});

test('correction: a gate that throws or answers malformed is a NAMED refusal, never an implicit allow', async () => {
  peerWireTraffic.resetForTests();
  const receiver = peerReceiver({ instanceId: STANDBY, nativeId: STANDBY_BRAIN, membershipHome: PRIMARY_BRAIN });
  const row = { instanceId: STANDBY, url: 'http://standby.example', enabled: true };
  const body = { v: 1, sourceInstanceId: PRIMARY_BRAIN, responseOriginInstanceId: PRIMARY_BRAIN, entries: [] };
  let fetches = 0;

  for (const [label, gate, expected] of [
    ['throws', () => { throw new Error('gate exploded'); }, 'population_dispatch_refused'],
    ['returns undefined', () => undefined, 'population_dispatch_refused'],
    ['returns an empty object', () => ({}), 'population_dispatch_refused'],
    ['ok is not true', () => ({ ok: 'yes' }), 'population_dispatch_refused'],
    ['code is not a token', () => ({ ok: false, code: 7 }), 'population_dispatch_refused'],
    ['refuses with its own code', () => ({ ok: false, code: 'population_not_admitted' }), 'population_not_admitted'],
  ]) {
    const transport = createTransport({
      fetchImpl: async (url, options) => { fetches += 1; return receiver.fetchImpl(url, options); },
      selfInstanceId: PRIMARY,
      peerHeadersFor: () => ({}),
      runBulk: async (job, send) => send(),
      beforeDispatch: gate,
    });
    const res = await transport.postApply({ row, domain: 'brain', scope: 'replica', assignmentDigest: DIGEST, body });
    assert.equal(res.ok, false, label);
    assert.equal(res.code, expected, label);
    assert.equal(transport.snapshot().frames, 0, label);
  }
  assert.equal(fetches, 0, 'no gate verdict dialled anything');
  assert.equal(trafficTotal(), 0, 'and none of them was counted');
});

test('correction: an ALREADY-aborted caller signal is never dialled — GET and POST alike', async () => {
  peerWireTraffic.resetForTests();
  const receiver = peerReceiver({ instanceId: STANDBY, nativeId: STANDBY_BRAIN, membershipHome: PRIMARY_BRAIN });
  let fetches = 0;
  const transport = createTransport({
    fetchImpl: async (url, options) => { fetches += 1; return receiver.fetchImpl(url, options); },
    selfInstanceId: PRIMARY,
    peerHeadersFor: () => ({}),
    runBulk: async (job, send) => send(),
  });
  const row = { instanceId: STANDBY, url: 'http://standby.example', enabled: true };
  const aborted = new AbortController();
  aborted.abort();

  const post = await transport.postApply({
    row, domain: 'brain', scope: 'replica', assignmentDigest: DIGEST, signal: aborted.signal,
    body: { v: 1, sourceInstanceId: PRIMARY_BRAIN, entries: [], populationMore: false },
  });
  assert.equal(post.ok, false);
  assert.equal(post.code, 'population_deadline_exceeded');

  const get = await transport.getVector({
    row, domain: 'brain', scope: 'own-origin', query: null, assignmentDigest: DIGEST, signal: aborted.signal,
  });
  assert.equal(get.ok, false);
  assert.equal(get.code, 'population_deadline_exceeded');

  assert.equal(fetches, 0, 'an aborted exchange is never dialled');
  assert.equal(trafficTotal(), 0, 'and never counted');
});

test('correction: a response the reader REFUSES is still counted as bytes actually read', async () => {
  peerWireTraffic.resetForTests();
  const row = { instanceId: STANDBY, url: 'http://standby.example', enabled: true };
  const body = { v: 1, sourceInstanceId: PRIMARY_BRAIN, entries: [{ origin: PRIMARY_BRAIN, rowId: 'r1', seq: 1 }], populationMore: false };

  // (1) Over the cap: both chunks arrived, so both are counted — the transport reports what it read,
  // not what it wished it had read.
  const chunks = [Buffer.alloc(24, 0x61), Buffer.alloc(24, 0x62)];
  let index = 0;
  const overCap = createTransport({
    fetchImpl: async () => ({
      status: 200,
      headers: { get: () => null },
      body: {
        getReader: () => ({
          read: async () => (index < chunks.length ? { done: false, value: chunks[index++] } : { done: true }),
          cancel: async () => {},
        }),
      },
    }),
    selfInstanceId: PRIMARY,
    peerHeadersFor: () => ({}),
    runBulk: async (job, send) => send(),
    maxResponseBytes: 32,
  });
  const refused = await overCap.postApply({ row, domain: 'brain', scope: 'replica', assignmentDigest: DIGEST, body });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'population_response_too_large');
  const refusedRow = peerWireTraffic.snapshot().peers.find((peer) => peer.peerId === STANDBY);
  assert.equal(refusedRow.byDomain['brain-replica'].received.jsonBytes, 48, 'the bytes that arrived are counted');
  assert.equal(refusedRow.byDomain['brain-replica'].sent.jsonBytes, Buffer.byteLength(JSON.stringify(body), 'utf8'));
  assert.equal(overCap.snapshot().frames, 0, 'nothing was ACKed');
  assert.equal(overCap.snapshot().failedSends, 1);

  // (2) An unparseable body: the text was delivered, so its length is counted even though nothing was
  // ACKed and the failure is named.
  const notJson = 'not json at all';
  const badJson = createTransport({
    fetchImpl: async () => ({ status: 200, headers: { get: () => null }, text: async () => notJson }),
    selfInstanceId: PRIMARY,
    peerHeadersFor: () => ({}),
    runBulk: async (job, send) => send(),
  });
  const parsed = await badJson.postApply({ row, domain: 'brain', scope: 'own-origin', assignmentDigest: DIGEST, body });
  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, 'population_response_invalid');
  const badRow = peerWireTraffic.snapshot().peers.find((peer) => peer.peerId === STANDBY);
  assert.equal(badRow.byDomain['brain-replica'].received.jsonBytes,
    48 + Buffer.byteLength(notJson, 'utf8'), 'an unparseable body still counts as bytes read');
  assert.equal(badRow.byDomain['brain-replica'].received.frames, 2);
});
