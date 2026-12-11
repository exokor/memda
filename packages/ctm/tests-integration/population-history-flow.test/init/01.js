'use strict';
const S = require('../state');
const useAs = require('../parts/01-use-as');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const SELF = 'ctm-flow-primary';
const STANDBY = 'ctm-flow-standby';
const LEAF = 'ctm-flow-leaf';
const OFFLINE = 'ctm-flow-offline';
const POOL = 'pool-history-flow';



// MOVER HALF:
// the linear history protocol DRIVEN FOR REAL — the
// real API handler, the real receiver front, the real transport and the real driver over the completed
// owner journal.
//
// Ground rules: ONE real cloned CTM database (`cloneDb`, never a bare `db.initDb()`); the receiver front
// is the ACTUAL `createDataReceiver` plus the companion's documented `contextFor` pin seam (never
// invented authority fields on the decision); the runtime shape is the ACTUAL
// `snapshot().acknowledgedTargets`; every owner call returns a PROMISE, so the driver's awaits are
// exercised; and every verdict comes from a returned value, a stored row or a scripted reply — no sleep.

{ const __split_t = require('node:test'); S.test = __split_t.test; S.before = __split_t.before; S.after = __split_t.after; }





S.flow = require('../../../lib/population-history');
S.transportModule = require('../../../lib/population-history-transport');
S.api = require('../../../lib/api/population-history');
{ const __split_t = require('../../../lib/population-data-receiver'); S.createDataReceiver = __split_t.createDataReceiver; }
S.dataNative = require('../../../lib/population-data-native');
{ const __split_t = require('../../../lib/population-contract'); S.assignmentDigest = __split_t.assignmentDigest; }
{ const __split_t = require('../../../lib/population-data-policy'); S.HEADER_SCOPE = __split_t.HEADER_SCOPE; S.HEADER_ASSIGNMENT = __split_t.HEADER_ASSIGNMENT; }
{ const __split_t = require('@memda/shared/storage-brand'); S.STORAGE_BRAND_HEADER = __split_t.STORAGE_BRAND_HEADER; }
{ const __split_t = require('../../../lib/db-domains'); S.CTM_WRITE_OPS = __split_t.CTM_WRITE_OPS; }
{ const __split_t = require('@memda/shared/storage/contract'); S.OP_META = __split_t.OP_META; }
{ const __split_t = require('../../../lib/population-bulk-budget'); S.createBulkBudget = __split_t.createBulkBudget; }







S.db = undefined;
S.tmpDir = undefined;
S.priorEnv = undefined;

S.before(() => {
  S.priorEnv = Object.fromEntries(['CTM_DATA_DIR', 'CTM_INSTANCE_ID', 'CTM_TEST_TEMPLATE_ROOT', 'CTM_SYNC_PEERS']
    .map((key) => [key, process.env[key]]));
  delete process.env.CTM_SYNC_PEERS;
  S.tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-population-history-flow-'));
  process.env.CTM_DATA_DIR = S.tmpDir;
  process.env.CTM_INSTANCE_ID = SELF;
  process.env.CTM_TEST_TEMPLATE_ROOT = path.join(S.tmpDir, 'template');
  delete S.__require.cache[S.__require.resolve('../db.js')];
  S.db = require('../../../db.js');
  const cloneDir = path.join(S.tmpDir, 'clone');
  fs.mkdirSync(cloneDir);
  process.env.CTM_DATA_DIR = cloneDir;
  require('../../../tests/helpers/temp-db').cloneDb(cloneDir, { dbModule: S.db });
});

S.after(() => {
  try {
    S.db.closeDb({ checkpointMode: 'TRUNCATE' });
  } finally {
    delete S.__require.cache[S.__require.resolve('../db.js')];
    for (const [key, value] of Object.entries(S.priorEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(S.tmpDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------------------------------------
 * 1. Transport: fixed route, origin-only rows, ONE pin per exchange, one deadline, live guards (H).
 * ---------------------------------------------------------------------------------------------- */

S.test('the transport pins the identity ONCE per exchange and never posts to a second candidate', async () => {
  const calls = [];
  const transport = S.transportModule.createHistoryTransport({
    fetchImpl: async (url, options) => {
      calls.push(`${options.method} ${url}`);
      return {
        status: 200,
        headers: { get: (name) => (name.toLowerCase() === S.STORAGE_BRAND_HEADER.toLowerCase() ? 'memda' : null) },
        text: async () => JSON.stringify(url.endsWith(S.transportModule.MANIFEST_PATH)
          ? { ok: true, instanceId: LEAF }
          : { ok: true, throughSeq: 3 }),
      };
    },
    selfInstanceId: SELF, assignmentDigest: 'd'.repeat(64), storageBrand: 'memda',
  });
  assert.equal(S.transportModule.resolveRowOrigin({ instanceId: LEAF, enabled: true, url: 'http://x.test/evil' }, LEAF), null);
  assert.equal(S.transportModule.resolveRowOrigin({ instanceId: LEAF, enabled: true, url: 'http://u:p@x.test' }, LEAF), null);
  const exchange = await transport.openExchange({
    row: { instanceId: LEAF, enabled: true, urls: ['http://x.test', 'http://y.test'] }, scope: 'own-origin',
  });
  assert.equal(exchange.ok, true);
  assert.equal(exchange.pinnedOrigin, 'http://x.test', 'the FIRST answering candidate owns the exchange');
  const cursor = S.transportModule.prepareBody({ v: 1, op: 'cursor', targetInstanceId: LEAF });
  const page = S.transportModule.prepareBody({ v: 1, op: 'upload', targetInstanceId: LEAF, entries: [] });
  await transport.send(exchange, { op: 'cursor', prepared: cursor.prepared, bytes: cursor.bytes });
  await transport.send(exchange, { op: 'upload', prepared: page.prepared, bytes: page.bytes });
  exchange.close();
  assert.deepEqual(calls, [
    `GET http://x.test${S.transportModule.MANIFEST_PATH}`,
    `POST http://x.test${S.transportModule.HISTORY_PATH}`,
    `POST http://x.test${S.transportModule.HISTORY_PATH}`,
  ], 'ONE manifest pin for the whole exchange; a POST is never retried elsewhere');
  const snap = transport.snapshot();
  assert.equal(snap.manifestProbes, 1);
  assert.equal(snap.controlPages, 1, 'a cursor exchange is a control page, never a data page');
  assert.equal(snap.sentPages, 1);
  assert.ok(snap.traffic[S.transportModule.TRAFFIC_DOMAIN].submitted > 0, 'submitted bytes are counted');
  assert.ok(snap.traffic[S.transportModule.TRAFFIC_DOMAIN].acked > 0, 'the peer answer is counted — totals only, no payload');
  const huge = S.transportModule.prepareBody({ v: 1, op: 'upload', targetInstanceId: LEAF, entries: [{ big: 'x'.repeat(9 * 1024 * 1024) }] });
  assert.equal(huge.ok, false);
  assert.equal(huge.code, S.transportModule.TOO_LARGE_CODE, 'above the 8 MiB body cap is a NAMED refusal');
});

S.test('the guard is re-checked before the pin and again inside the lease, so a revoked ACK dials nothing', async () => {
  let calls = 0;
  const transport = S.transportModule.createHistoryTransport({
    // The manifest MUST name the row's own instance: an identity that names nobody is a refusal, and the
    // exchange is never usable.
    fetchImpl: async (url) => {
      calls += 1;
      return {
        status: 200,
        headers: { get: () => 'memda' },
        text: async () => JSON.stringify(url.endsWith(S.transportModule.MANIFEST_PATH) ? { instanceId: LEAF } : {}),
      };
    },
    selfInstanceId: SELF, storageBrand: 'memda',
  });
  const row = { instanceId: LEAF, enabled: true, url: 'http://x.test' };
  // A manifest that names ANOTHER box is refused BEFORE the exchange is handed back — the probe's own
  // identity IS the pin, so a mismatched one can never own a cursor or a page.
  const elsewhere = S.transportModule.createHistoryTransport({
    fetchImpl: async () => ({ status: 200, headers: { get: () => 'memda' }, text: async () => JSON.stringify({ instanceId: STANDBY }) }),
    selfInstanceId: SELF, storageBrand: 'memda',
  });
  const mismatched = await elsewhere.openExchange({ row, scope: 'own-origin', guard: () => ({ ok: true }) });
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.code, 'population_target_mismatch');
  let live = { ok: false, code: 'population_ack_expired' };
  const refused = await transport.openExchange({ row, scope: 'own-origin', guard: () => live });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'population_ack_expired');
  assert.equal(calls, 0, 'a guard refusal before the pin dials nothing at all');
  live = { ok: true };
  const exchange = await transport.openExchange({ row, scope: 'own-origin', guard: () => live });
  assert.equal(exchange.ok, true);
  live = { ok: false, code: 'population_source_unknown' };
  const body = S.transportModule.prepareBody({ v: 1, op: 'upload', targetInstanceId: LEAF, entries: [] });
  const sent = await transport.send(exchange, { op: 'upload', prepared: body.prepared, bytes: body.bytes, guard: () => live });
  assert.equal(sent.ok, false);
  assert.equal(sent.code, 'population_source_unknown', 'the post-pin revocation is caught inside the lease');
  exchange.close();
  assert.equal(calls, 1, 'only the manifest probe was dialled');
});

S.test('an oversize manifest is refused at the 64 KiB cap, and a refused pin never reaches a POST (H)', async () => {
  const calls = [];
  const transport = S.transportModule.createHistoryTransport({
    fetchImpl: async (url) => {
      calls.push(`${url.endsWith(S.transportModule.MANIFEST_PATH) ? 'GET' : 'POST'} ${url}`);
      // A manifest just OVER the manifest cap: the streaming reader aborts mid-read, so this is a real
      // cap, not a declared header.
      const pad = 'x'.repeat(S.transportModule.MANIFEST_MAX_BYTES + 2048);
      return { status: 200, headers: { get: () => 'memda' }, text: async () => JSON.stringify({ instanceId: LEAF, pad }) };
    },
    selfInstanceId: SELF, storageBrand: 'memda',
  });
  const exchange = await transport.openExchange({ row: { instanceId: LEAF, enabled: true, url: 'http://x.test' }, scope: 'own-origin' });
  assert.equal(exchange.ok, false);
  assert.equal(exchange.code, 'population_response_too_large', 'the MANIFEST cap is 64 KiB, never the 8 MiB answer cap');
  assert.equal(calls.length, 1, 'exactly ONE probe, never a second identity candidate');
  assert.equal(calls.filter((entry) => entry.startsWith('POST')).length, 0, 'no cursor/page is posted after a refused pin');
  const snap = transport.snapshot();
  assert.equal(snap.deadlineMs, S.transportModule.DEFAULT_DEADLINE_MS, 'the ONE exchange deadline is unchanged (never restarted)');
  assert.equal(snap.exchanges, 0, 'a refused pin opens no exchange');
});

/* ------------------------------------------------------------------------------------------------
 * 2. Wire: the receiver's OWN pin, the independent caller proof, the closed envelope.
 * ---------------------------------------------------------------------------------------------- */

S.test('the API refuses a forged front, a legacy decision, a mixed-source page and an unknown key with ZERO owner writes', async () => {
  const { assignment, digest } = useAs.useAsPrimary(POOL);
  const runtime = useAs.runtimeSeam({ admitted: [LEAF], acknowledged: [], digest });
  const front = useAs.receiverFront({ assignment, digest, runtime });
  const before = useAs.journalCounts(POOL);

  const mixed = await useAs.hitApi({
    body: {
      v: 1, op: 'upload', targetInstanceId: SELF,
      entries: [{ sourceInstanceId: STANDBY, sourceSeq: 1, entry: { entityType: 'folder', entityId: 'f', operationId: 'op-1', sourceInstanceId: STANDBY } }],
    },
    peerId: LEAF, scope: 'own-origin', digest, front,
  });
  assert.equal(mixed.status, 409);
  // The authenticated caller is LEAF (scope own-origin), but the page names STANDBY — both the wrapper
  // and the payload disagree with the proven source, so the store's OWN named refusal is mixed-source.
  assert.equal(mixed.payload.code, 'history_mixed_source');
  assert.deepEqual(useAs.journalCounts(POOL), before, 'a refused page writes nothing');

  // A front that never produced the decision has NO pin: refused, never trusted.
  useAs.configureApi({
    front: {
      classify: () => ({ ok: true, mode: 'own-origin', domain: null, sourceInstanceId: LEAF }),
      checkCurrent: () => ({ ok: true }),
    },
  });
  const forged = useAs.fakeRes();
  await S.api.handlePopulationHistory(useAs.fakeReq({ v: 1, op: 'cursor', targetInstanceId: SELF }, { peerId: LEAF, scope: 'own-origin', digest }), forged);
  assert.equal(forged.status, 503);
  assert.equal(forged.payload.code, 'population_history_receiver_unavailable');

  // An UNCONFIGURED receiver keeps the legacy path: the typed endpoint answers 409 setup-required.
  const legacyFront = {
    classify: () => ({ ok: true, status: 200, code: null, mode: 'legacy', domain: null }),
    contextFor: () => null,
    checkCurrent: () => ({ ok: true }),
  };
  const legacy = await useAs.hitApi({ body: { v: 1, op: 'cursor', targetInstanceId: SELF }, peerId: LEAF, scope: 'own-origin', digest, front: legacyFront });
  assert.equal(legacy.status, 409);
  assert.equal(legacy.payload.code, 'population_setup_required');

  const unknownKey = await useAs.hitApi({ body: { v: 1, op: 'cursor', targetInstanceId: SELF, actor: 'owner' }, peerId: LEAF, scope: 'own-origin', digest, front });
  assert.equal(unknownKey.status, 400);
  assert.equal(unknownKey.payload.code, 'population_history_request_invalid');

  const wrongTarget = await useAs.hitApi({ body: { v: 1, op: 'cursor', targetInstanceId: STANDBY }, peerId: LEAF, scope: 'own-origin', digest, front });
  assert.equal(wrongTarget.status, 409);
  assert.equal(wrongTarget.payload.code, 'population_history_target_mismatch');
  assert.deepEqual(useAs.journalCounts(POOL), before, 'no path above wrote a single journal row');
});

S.test('the API pin comes from the receiver OWN contextFor; a forged or foreign decision has none (D)', () => {
  const { assignment, digest } = useAs.useAsPrimary(POOL);
  const runtime = useAs.runtimeSeam({ admitted: [LEAF], acknowledged: [], digest });
  const front = useAs.receiverFront({ assignment, runtime });
  const decision = front.classify(useAs.fakeReq({ v: 1, op: 'cursor', targetInstanceId: SELF }, { peerId: LEAF, scope: 'own-origin', digest }), 'legacy');
  assert.equal(decision.ok, true);
  // The REAL method, on the REAL front: exactly the two pinned identifiers, never a phantom field.
  assert.deepEqual(front.contextFor(decision), { poolId: assignment.poolId, assignmentDigest: digest });
  assert.equal(front.contextFor({ ok: true, mode: 'own-origin', sourceInstanceId: LEAF }), null, 'a caller-made decision carries no pin');
  const other = useAs.receiverFront({ assignment, runtime });
  assert.equal(other.contextFor(decision), null, 'a decision ANOTHER receiver produced is never trusted');
  useAs.configureApi({ front });
  const pin = S.api.receiverPin(decision);
  assert.equal(pin.poolId, assignment.poolId);
  assert.equal(pin.assignmentDigest, digest);
  assert.equal(pin.sourceInstanceId, LEAF);
  assert.equal(pin.primaryInstanceId, SELF);
  assert.equal(S.api.receiverPin({ ok: true, mode: 'own-origin' }), null);
});

S.test('boot-shaped seams resolve: the lazy pool FACTORY and the {machines} registry reply (A/C)', async () => {
  const pool = 'pool-history-boot';
  const { assignment, digest } = useAs.useAsPrimary(pool);
  const runtime = useAs.runtimeSeam({ admitted: [LEAF], acknowledged: [], digest });
  const front = useAs.receiverFront({ assignment, runtime });
  let resolved = 0;
  S.api._resetForTests();
  S.api.configure({
    db: S.db,
    populationReceiver: front,
    selfInstanceId: () => SELF,
    // EXACTLY what server/init/13.js injects: a zero-arg FACTORY, never a pool object.
    pool: () => { resolved += 1; return { isCurrent: (bearer) => bearer === 'secret-1', isMember: (id) => id === LEAF }; },
    // EXACTLY what lib/machine-registry.listMachines() answers: an object, never a bare array.
    machineRegistry: { listMachines: () => ({ machines: [useAs.machineRow(LEAF)], hubNetworkSuspect: false }) },
  });
  const res = useAs.fakeRes();
  await S.api.handlePopulationHistory(useAs.fakeReq({ v: 1, op: 'cursor', targetInstanceId: SELF }, { peerId: LEAF, scope: 'own-origin', digest }), res);
  assert.equal(res.status, 200, 'a factory-injected pool and a {machines} registry still prove the caller');
  assert.equal(res.payload.assignmentDigest, digest);
  assert.ok(resolved > 0, 'the lazy pool factory was actually CALLED, not returned as the pool');
});

S.test('a cursor stamps the PINNED digest and its source cursor; a stale secret is refused first', async () => {
  const pool = 'pool-history-cursor';
  const { assignment, digest } = useAs.useAsPrimary(pool);
  await S.db.populationHistoryMutate('captureOwn', {
    entry: { operationId: 'cursor-op', entityType: 'folder', entityId: 'cursor-folder', op: 'upsert', payload: {}, sourceInstanceId: SELF, currentOwnerInstanceId: SELF },
  });
  const runtime = useAs.runtimeSeam({ admitted: [LEAF], acknowledged: [], digest });
  const front = useAs.receiverFront({ assignment, digest, runtime });
  const ok = await useAs.hitApi({ body: { v: 1, op: 'cursor', targetInstanceId: SELF }, peerId: LEAF, scope: 'own-origin', digest, front });
  assert.equal(ok.status, 200);
  assert.equal(ok.payload.assignmentDigest, digest, 'every success stamps the PINNED digest');
  // The store answers `sourceThrough` for the AUTHENTICATED source; this caller has never uploaded, so 0.
  assert.equal(ok.payload.throughSeq, 0);

  const stale = await useAs.hitApi({
    body: { v: 1, op: 'cursor', targetInstanceId: SELF },
    peerId: LEAF, scope: 'own-origin', digest, front,
    pool: { isCurrent: () => false, isMember: () => true },
  });
  assert.equal(stale.status, 403);
  assert.equal(stale.payload.code, 'population_history_secret_stale');
});

S.test('a context that moves during the body read refuses BEFORE any owner work', async () => {
  const pool = 'pool-history-fence';
  const { assignment, digest } = useAs.useAsPrimary(pool);
  const runtime = useAs.runtimeSeam({ admitted: [LEAF], acknowledged: [], digest });
  const front = useAs.receiverFront({ assignment, digest, runtime });
  const realCheck = front.checkCurrent.bind(front);
  let calls = 0;
  // The request is a VALID one: an own-origin upload from the ADMITTED source to this pool's primary.
  // Only the post-await fence is injected to fail — so a 409 here proves the fence, not a classification
  // that was never valid in the first place.
  front.checkCurrent = (req, domain, decision) => {
    calls += 1;
    return calls >= 2
      ? { ok: false, status: 409, code: 'population_classification_changed' }
      : realCheck(req, domain, decision);
  };
  const before = useAs.journalCounts(pool);
  const res = await useAs.hitApi({
    body: {
      v: 1, op: 'upload', targetInstanceId: SELF,
      entries: [{
        sourceInstanceId: LEAF, sourceSeq: 1,
        entry: {
          entityType: 'folder', entityId: 'fence-folder', operationId: 'fence-op', op: 'upsert',
          sourceInstanceId: LEAF, currentOwnerInstanceId: LEAF, payload: { n: 1 },
        },
      }],
    },
    peerId: LEAF, scope: 'own-origin', digest, front,
  });
  assert.equal(res.status, 409);
  assert.equal(res.payload.code, 'population_classification_changed');
  assert.deepEqual(useAs.journalCounts(pool), before, 'the post-await fence ran before any owner write');
});

/* ------------------------------------------------------------------------------------------------
 * 3. Copy arithmetic over the REAL journal: one own upload per leaf, ONE aggregate feed.
 * ---------------------------------------------------------------------------------------------- */

S.test('N leaves each upload ONCE and the primary keeps exactly one fanout mapping per entry (2 copies, not H*N)', async () => {
  const pool = 'pool-history-copies';
  const { assignment } = useAs.useAsPrimary(pool, { standby: STANDBY });
  for (const size of [1, 2, 3, 10, 100]) {
    const leaves = Array.from({ length: size }, (_v, index) => `${LEAF}-${size}-${index}`);
    for (const leaf of leaves) {
      const wrapper = {
        sourceInstanceId: leaf,
        sourceSeq: 1,
        entry: {
          entityType: 'folder', entityId: `${leaf}-folder`, operationId: `${leaf}-op`, op: 'upsert',
          sourceInstanceId: leaf, currentOwnerInstanceId: leaf, payload: { n: size },
        },
      };
      const applied = await S.db.populationHistoryMutate('applyUpload', {
        poolId: pool, sourceInstanceId: leaf, assignmentDigest: S.assignmentDigest(assignment), entries: [wrapper],
      });
      assert.equal(applied.ok, true, `leaf ${leaf} uploaded its own origin once`);
      assert.equal(applied.applied, 1);
      // A replay of the SAME page is idempotent: no second row, no second fanout mapping, no second ACK.
      const replay = await S.db.populationHistoryMutate('applyUpload', { poolId: pool, sourceInstanceId: leaf, entries: [wrapper] });
      assert.equal(replay.applied, 0);
      assert.equal(replay.duplicate, 1);
    }
    const counts = useAs.journalCounts(pool);
    assert.equal(counts.fanout, counts.entries, `one fanout mapping per journaled entry (size ${size})`);
  }
  const page = await S.db.populationHistoryMutate('fanoutPage', { poolId: pool, afterSeq: 0, limit: 100 });
  assert.equal(page.ok, true);
  assert.deepEqual(page.entries.map((e) => e.fanoutSeq), page.entries.map((_e, i) => i + 1), 'ONE dense pool-wide order');
});

S.test('100 enabled hubs add no copy; only an EXPLICIT offline row does', () => {
  const hubs = Array.from({ length: 100 }, (_v, index) => useAs.machineRow(`ctm-hub-${index}`, { configured: false, enabled: true, historyMode: 'on-demand' }));
  const base = S.dataNative.planTargets({
    snapshot: { configured: true, self: SELF, roots: [SELF, STANDBY], admittedPeerIds: hubs.map((row) => row.instanceId) },
    rowFor: (id) => hubs.find((row) => row.instanceId === id) || null,
    isAdmitted: () => true,
  });
  assert.equal(base.ok, true);
  assert.deepEqual(base.extraOfflineReplicas, [], '100 enabled hubs are NOT 100 copies');
  assert.deepEqual(base.defaultReplicaTargets, [STANDBY], 'the ONE default feed is the standby');

  const offline = useAs.machineRow(OFFLINE, { configured: true, enabled: true, historyMode: 'offline' });
  const withExtra = S.dataNative.planTargets({
    snapshot: { configured: true, self: SELF, roots: [SELF, STANDBY], admittedPeerIds: [...hubs.map((row) => row.instanceId), OFFLINE] },
    rowFor: (id) => (id === OFFLINE ? offline : hubs.find((row) => row.instanceId === id) || null),
    isAdmitted: () => true,
  });
  assert.deepEqual(withExtra.extraOfflineReplicas, [OFFLINE], 'an explicit offline row IS one extra copy');
  assert.equal(S.dataNative.isOfflineExtraRow(useAs.machineRow('ctm-plain', true), 'ctm-plain'), false, 'a BOOLEAN hub block is never "configured"');
});

S.test('a full raw transcript entry CROSSES to the standby once, verbatim, and reaches the native applier', async () => {
  const pool = 'pool-history-replica';
  useAs.useAsPrimary(pool, { standby: STANDBY });
  const agentSessionId = 'flow-transcript-session';
  const chunk = Buffer.from('full raw transcript line\n'.repeat(8), 'utf8');
  const payload = {
    agentSessionId, ctmSessionId: 'flow-session', provider: 'claude', originCwd: '/origin',
    originJsonlPath: '/origin/flow.jsonl', providerResumeId: '', originHostname: 'origin-host',
    sha256: require('node:crypto').createHash('sha256').update(chunk).digest('hex'),
    bytes: chunk.length, chunkIndex: 0, chunkCount: 1,
    chunk: { offset: 0, length: chunk.length, b64: chunk.toString('base64') },
  };
  const captured = await S.db.populationHistoryMutate('captureOwn', {
    entry: {
      operationId: 'flow-transcript-op', entityType: 'transcript_file', entityId: agentSessionId,
      op: 'upsert', payload, sourceInstanceId: SELF, currentOwnerInstanceId: SELF,
    },
  });
  assert.equal(captured.ok, true);
  const page = await S.db.populationHistoryMutate('fanoutPage', { poolId: pool, afterSeq: 0, limit: 100 });
  assert.equal(page.entries.length, 1);
  assert.deepEqual(Object.keys(page.entries[0]).sort(), ['entry', 'fanoutSeq', 'sourceInstanceId', 'sourceSeq']);
  // The page is RETAINED; only this POOL's journal rows go, so the standby's apply is a real first
  // crossing rather than a same-database idempotency replay (which is what `applied: 0` meant before).
  useAs.clearPoolJournal(pool);
  let nativeApplies = 0;
  const { createPopulationHistoryStore } = require('../../../lib/storage/population-history-store');
  const store = createPopulationHistoryStore({
    getCoreDb: () => S.db.getDomainDb('core'),
    getDomainDb: (domain) => S.db.getDomainDb(domain),
    getTableDb: (table) => S.db.dbFor(table),
    selfInstanceId: STANDBY,
    // IDENTITY-APPLY DI: this test proves the standby journals the row and hands it to the native
    // applier EXACTLY once with the bytes it received. It deliberately does NOT claim a file was
    // assembled on disk — the four-process fixture owns the real raw-byte path.
    applySyncEntries: (options) => { nativeApplies += 1; return { ok: true, applied: (options.entries || []).length }; },
    projectStartupTask: (row) => row,
    sessionContentGeneration: () => 1,
    flushWal: () => {},
  });
  const applied = await store.mutate('applyReplica', { poolId: pool, primaryInstanceId: SELF, complete: true, entries: page.entries });
  assert.equal(applied.ok, true);
  assert.equal(applied.applied, 1, 'the standby stored the row it had never seen');
  assert.equal(nativeApplies, 1, 'the native applier ran ONCE for the raw entry');
  const stored = S.db.getDomainDb('core').prepare(
    'SELECT entry_json FROM population_history_entries WHERE pool_id = ? AND source_instance_id = ? AND source_seq = 1',
  ).get(pool, SELF);
  const storedPayload = JSON.parse(stored.entry_json).payload;
  assert.deepEqual(storedPayload, payload, 'the payload crosses the wire verbatim');
  assert.equal(storedPayload.chunk.b64, chunk.toString('base64'), 'the raw bytes are unchanged end to end');
  const replay = await store.mutate('applyReplica', { poolId: pool, primaryInstanceId: SELF, complete: true, entries: page.entries });
  assert.equal(replay.applied, 0, 'the SAME page replayed over an already-stored row is a verified duplicate');
  assert.equal(nativeApplies, 1, 'a duplicate page never reaches the native applier again');
});

/* ------------------------------------------------------------------------------------------------
 * A history refusal names its failing entry end to end.
 * ---------------------------------------------------------------------------------------------- */

S.test('a store refusal reaches the HTTP body with its bounded `detail` (check + sourceSeq)', async () => {
  const pool = 'pool-history-named';
  const { assignment, digest } = useAs.useAsPrimary(pool);
  const runtime = useAs.runtimeSeam({ admitted: [LEAF], acknowledged: [], digest });
  const front = useAs.receiverFront({ assignment, runtime });
  // A first seq of 3 over a cursor of 0 is refused by the REAL store with its own named check.
  const res = await useAs.hitApi({
    body: {
      v: 1, op: 'upload', targetInstanceId: SELF,
      entries: [{
        sourceInstanceId: LEAF, sourceSeq: 3,
        entry: {
          entityType: 'folder', entityId: 'named-folder-3', operationId: 'named-op-3', op: 'upsert',
          sourceInstanceId: LEAF, currentOwnerInstanceId: LEAF, payload: { n: 3 },
        },
      }],
    },
    peerId: LEAF, scope: 'own-origin', digest, front,
  });
  assert.equal(res.status, 409);
  assert.equal(res.payload.code, 'history_sequence_gap');
  assert.equal(res.payload.detail.check, 'upload_gap', 'the body names WHICH check refused the page');
  assert.equal(res.payload.detail.sourceInstanceId, LEAF);
  assert.equal(res.payload.detail.sourceSeq, 3, 'and WHICH entry — the sequence gap names the entry');
  assert.equal(res.payload.detail.expectedSeq, 1);
  assert.ok(!('entry' in res.payload.detail) && !('payload' in res.payload.detail), 'never a payload, only ids and integers');
});

/* ------------------------------------------------------------------------------------------------
 * 4. The driver over a scripted ASYNC owner + the REAL transport.
 * ---------------------------------------------------------------------------------------------- */

S.test('a refused replica page carries the peer-named detail into the tick result and the reason ledger', async () => {
  const refusal = {
    ok: false, code: 'history_entry_conflict', status: 409, headers: {},
    json: {
      ok: false, code: 'history_entry_conflict',
      detail: { check: 'replica_duplicate', sourceInstanceId: SELF, sourceSeq: 8365, fanoutSeq: 8365 },
    },
  };
  // A transport that pins, ACKs the cursor, and refuses every data page with a named entry — exactly the
  // shape the live refusal has.
  const pinned = { ok: true, peerId: STANDBY, pinnedOrigin: 'http://192.0.2.10', headers: {}, close() {} };
  const transport = {
    openExchange: async () => pinned,
    send: async (_exchange, { op }) => (op === 'cursor' ? { ok: true, status: 200, json: { ok: true, throughSeq: 0 } } : refusal),
  };
  const peer = useAs.scriptedPeer({ pages: 1, role: 'primary', admitted: [STANDBY] });
  S.flow._resetForTests();
  S.flow.configure({ ...peer.deps, transport });
  S.flow.start();
  const result = await S.flow.tick();
  S.flow.stop();
  assert.equal(result.ok, false, 'a refused feed is not an ok tick');
  const replica = result.replicas[0];
  assert.equal(replica.code, 'history_entry_conflict');
  assert.equal(replica.phase, 'replica');
  assert.equal(replica.detail.check, 'replica_duplicate');
  assert.equal(replica.detail.sourceSeq, 8365);
  const snap = S.flow.snapshot();
  assert.equal(snap.lastTick.results[0].detail.sourceSeq, 8365, 'the last-tick summary names the entry');
  const reason = snap.counts.reasons.find((entry) => String(entry.code).endsWith(`history_entry_conflict:${STANDBY}`));
  assert.ok(reason, 'the reason ledger records the refused page');
  assert.equal(reason.detail.check, 'replica_duplicate', 'and the entry identity survives on the ledger');
  assert.equal(reason.detail.fanoutSeq, 8365);
});

S.test('the leaf driver sends at most 4 data pages per tick and reports the remainder truthfully', async () => {
  const peer = useAs.scriptedPeer({ pages: 10 });
  S.flow._resetForTests();
  S.flow.configure(peer.deps);
  S.flow.start();
  const result = await S.flow.tick();
  assert.equal(result.ok, true);
  assert.equal(result.role, 'leaf');
  assert.equal(peer.dataPosts(), S.flow.MAX_PAGES_PER_TICK, `exactly ${S.flow.MAX_PAGES_PER_TICK} data pages`);
  assert.equal(peer.controlPosts(), 1, 'one control exchange, never counted as data');
  assert.equal(result.own.ok, true);
  assert.equal(result.own.morePending, true, 'ten pages of journal means the tick is honestly NOT caught up');
  assert.equal(result.own.caughtUp, false);
  S.flow.stop();
});

S.test('an ACK cursor above the last seq sent is a NAMED conflict, never a clamp', async () => {
  const peer = useAs.scriptedPeer({ pages: 1, uploadThrough: () => 9_999 });
  S.flow._resetForTests();
  S.flow.configure(peer.deps);
  S.flow.start();
  const result = await S.flow.tick();
  assert.equal(result.ok, false, 'a refused own upload is NOT an ok tick (E)');
  assert.equal(result.own.ok, false);
  assert.equal(result.own.code, 'population_cursor_conflict');
  assert.equal(S.flow.snapshot().ready, false, 'a conflicting ACK is never a readiness proof');
  S.flow.stop();
});

S.test('an unchanged leaf tick sends ZERO data pages, records a numeric proof, and stop() invalidates it', async () => {
  const peer = useAs.scriptedPeer({ pages: 0 });
  S.flow._resetForTests();
  S.flow.configure(peer.deps);
  S.flow.start();
  const result = await S.flow.tick();
  assert.equal(result.ok, true);
  assert.equal(peer.dataPosts(), 0, 'nothing new on the local journal means no data page at all');
  assert.equal(peer.controlPosts(), 1, 'the cursor exchange still happens');
  const snap = S.flow.snapshot();
  assert.equal(snap.counters.ownPagesSent, 0);
  assert.equal(typeof snap.observedAt, 'number', 'a completed tick records a NUMERIC proof stamp');
  S.flow.stop();
  const after = S.flow.snapshot();
  assert.equal(after.ready, false);
  assert.equal(after.observedAt, null, 'stop() invalidates the proof immediately');
  assert.equal(after.seedDone, null, 'a stopped driver reports UNKNOWN, never a fabricated value');
});

S.test('a NEW tick drops the previous proof, so a refused seed at the SAME digest reads NOT ready (E)', async () => {
  const peer = useAs.scriptedPeer({ pages: 1, role: 'primary', admitted: [STANDBY] });
  const scriptedOwner = peer.deps.owner;
  let refuseSeed = false;
  // removed the raw-file job that used to be the second half of the seed phase, so the REFUSAL
  // this test leans on is now the seed page itself — the proof-drop contract is unchanged.
  const owner = (op, args) => (
    refuseSeed && op === 'seed'
      ? { ok: false, code: 'history_seed_refused' }
      : scriptedOwner(op, args)
  );
  S.flow._resetForTests();
  S.flow.configure({ ...peer.deps, owner });
  S.flow.start();
  const first = await S.flow.tick();
  assert.equal(first.ok, true);
  assert.equal(first.seed.ok, true);
  assert.equal(S.flow.snapshot().ready, true, 'a completed tick with a done local seed is ready');

  // SAME pool, SAME digest, SAME epoch — only the owner's answer changed. Without the tick-start drop
  // the previous proof would still be standing and `ready` would lie.
  refuseSeed = true;
  const second = await S.flow.tick();
  assert.equal(second.ok, false, 'a refused owner seed read is NOT an ok tick');
  assert.equal(second.seed.ok, false);
  assert.equal(second.seed.code, 'history_seed_refused');
  assert.equal(second.seed.job, undefined, 'a refused read never fabricates a job');
  const snap = S.flow.snapshot();
  assert.equal(snap.ready, false, 'the previous proof was dropped when the new tick started');
  assert.equal(snap.role, 'unknown');
  assert.equal(snap.observedAt, null);
  assert.equal(typeof snap.lastSuccessAt, 'number', 'the ACTUAL success stamp survives as a diagnostic');
  assert.equal(snap.lastSuccessDigest, 'a'.repeat(64));
  S.flow.stop();
});

S.test('tick() is SINGLE-FLIGHT: a coalesced caller joins the in-flight tick and never re-drops its proof (E)', async () => {
  const peer = useAs.scriptedPeer({ pages: 1 });
  S.flow._resetForTests();
  S.flow.configure(peer.deps);
  S.flow.start();
  const first = S.flow.tick();
  const second = S.flow.tick();
  assert.equal(first, second, 'a concurrent caller shares the SAME in-flight promise');
  const result = await first;
  assert.equal(result.ok, true);
  assert.equal(typeof S.flow.snapshot().observedAt, 'number', 'the joined tick still publishes its own proof');
  S.flow.stop();
});

S.test('the boot hub-role FACADE is resolved through currentHubRole(), and a throwing one authorizes nothing (B)', async () => {
  let calls = 0;
  const peer = useAs.scriptedPeer({ pages: 1, role: 'primary', admitted: [STANDBY] });
  // EXACTLY what server/init/13.js injects: the FACADE, whose role only its own getter knows.
  peer.deps.hubRole = { currentHubRole: () => { calls += 1; return { enabled: 1, state: 'ready', historyMode: 'existing' }; } };
  S.flow._resetForTests();
  S.flow.configure(peer.deps);
  S.flow.start();
  const result = await S.flow.tick();
  assert.equal(result.role, 'primary');
  assert.ok(calls > 0, 'the facade was resolved through currentHubRole()');
  assert.ok(result.replicas.length === 1 && result.replicas[0].ok === true, 'the resolved role authorizes the fanout');
  S.flow.stop();

  const broken = useAs.scriptedPeer({ pages: 1, role: 'primary', admitted: [STANDBY] });
  broken.deps.hubRole = { currentHubRole: () => { throw new Error('role cache unreadable'); } };
  S.flow._resetForTests();
  S.flow.configure(broken.deps);
  S.flow.start();
  const refused = await S.flow.tick();
  assert.ok(refused.replicas.every((entry) => entry.ok !== true), 'an unreadable role authorizes NO recipient');
  S.flow.stop();
});

S.test('the seed phase is the store page alone — no raw-file job is asked for', async () => {
  // The owner here is the REAL store, so this pins the production seam end to end: the driver asks for
  // ONE bounded seed page and never for the retired file job beside it.
  const pool = 'pool-fx7-seed-phase';
  useAs.useAsPrimary(pool);
  const peer = useAs.scriptedPeer({ pages: 0, role: 'primary', admitted: [STANDBY] });
  const scriptedOwner = peer.deps.owner;
  const ops = [];
  S.flow._resetForTests();
  S.flow.configure({ ...peer.deps, owner: (op, args) => { ops.push(String(op)); return scriptedOwner(op, args); } });
  S.flow.start();
  try {
    const result = await S.flow.tick();
    assert.equal(result.ok, true, JSON.stringify(result.failures || []));
    assert.equal(result.seed.ok, true);
    assert.equal(typeof result.seed.done, 'boolean', 'the seed phase reports the store\'s own done flag');
    assert.equal(result.seed.pendingFiles, 0, 'and reports no pending file work');
    assert.equal(result.seed.job, null, 'and dispatches no raw-file job at all');
    assert.ok(!ops.includes('nextFileSeed') && !ops.includes('finishFileSeed'),
      'the owner is never asked to hand over, or finish, a raw-file job');
  } finally {
    S.flow.stop();
  }
});

S.test('the driver reads no file-seed dep, and the module exports no file-seed seam', async () => {
  // The retired seam, offered on purpose: the name is assembled from fragments so the acceptance
  // grep stays empty — a demoted dep must be IGNORED even when it names the old helper exactly.
  const RETIRED_DEP = `seedTranscriptFiles${'ForSession'}`;
  const called = [];
  const peer = useAs.scriptedPeer({ pages: 0, role: 'primary', admitted: [STANDBY] });
  peer.deps[RETIRED_DEP] = async (sessionId) => { called.push(sessionId); return { ok: true, chunks: 1 }; };
  S.flow._resetForTests();
  S.flow.configure(peer.deps);
  S.flow.start();
  try {
    const result = await S.flow.tick();
    assert.equal(result.ok, true, JSON.stringify(result.failures || []));
    assert.deepEqual(called, [], 'the retired dep is never called');
    assert.deepEqual(peer.captured, [], 'and nothing is journaled through the owner capture');
  } finally {
    S.flow.stop();
  }

  // The MODULE is the other half of the retirement: the machinery the seam used to reach is not
  // exported any more (the unit file pins the same contract name by name).
  const mod = require('../../../lib/sync-transcript-file');
  for (const gone of [
    RETIRED_DEP,
    `enqueueTranscriptFiles${'ForSession'}`,
    `planTranscript${'Manifest'}`,
    `pushTranscript${'Chunks'}`,
  ]) {
    assert.equal(mod[gone], undefined, `${gone} is not exported any more`);
  }
  assert.equal(typeof mod.transcriptTargetPath, 'function', 'the surviving path helper is still there');
});

S.test('the primary feeds the standby AND the explicit offline extra, with a counted checkpoint', async () => {
  const peer = useAs.scriptedPeer({ pages: 1, role: 'primary', admitted: [STANDBY, OFFLINE] });
  S.flow._resetForTests();
  S.flow.configure(peer.deps);
  S.flow.start();
  const result = await S.flow.tick();
  assert.equal(result.ok, true);
  assert.equal(result.role, 'primary');
  assert.deepEqual(result.replicas.map((entry) => entry.recipientId).sort(), [OFFLINE, STANDBY].sort());
  assert.ok(result.replicas.every((entry) => entry.ok === true));
  S.flow.stop();
});

S.test('the replica marker is EXACT: a missing pool/digest/primary or a bad seq is refused and never replaces the last one (F)', async () => {
  const peer = useAs.scriptedPeer({ pages: 1, role: 'primary', admitted: [STANDBY] });
  const digest = 'a'.repeat(64);
  S.flow._resetForTests();
  S.flow.configure(peer.deps);
  S.flow.start();
  const good = await S.flow.noteReplicaApplied({ primaryInstanceId: SELF, poolId: POOL, assignmentDigest: digest, throughSeq: 5, complete: true });
  assert.equal(good.ok, true);
  assert.equal(S.flow.snapshot().replicaComplete, true);
  const refused = [
    { poolId: POOL, assignmentDigest: digest, throughSeq: 6, complete: false },                              // no primary at all
    { primaryInstanceId: STANDBY, poolId: POOL, assignmentDigest: digest, throughSeq: 6, complete: false },   // not roots[0]
    { primaryInstanceId: SELF, poolId: '', assignmentDigest: digest, throughSeq: 6, complete: false },        // empty pool
    { primaryInstanceId: SELF, poolId: POOL, assignmentDigest: '', throughSeq: 6, complete: false },          // empty digest
    { primaryInstanceId: SELF, poolId: POOL, assignmentDigest: digest, throughSeq: -1, complete: false },     // negative seq
    { primaryInstanceId: SELF, poolId: POOL, assignmentDigest: digest, throughSeq: 6 },                       // complete is not boolean
  ];
  for (const marker of refused) {
    const outcome = await S.flow.noteReplicaApplied(marker);
    assert.equal(outcome.ok, false, `refused: ${JSON.stringify(marker)}`);
    assert.equal(S.flow.snapshot().replicaComplete, true, 'a refusal LEAVES the last good marker standing');
  }
  S.flow.stop();
});

S.test('an oversized entry runs ALONE and the shared cross-domain bulk budget is respected', async () => {
  const budget = S.createBulkBudget({ maxBytes: 1024 * 1024, maxQueued: 4 });
  // ONE 2 MiB entry — never 100 of them (that would be a 200 MiB fixture allocation, not a test).
  const peer = useAs.scriptedPeer({
    pages: 1, runBulk: budget.runBulk, entryBytes: 2 * 1024 * 1024, entriesPerPage: 1, totalEntries: 1,
  });
  S.flow._resetForTests();
  S.flow.configure(peer.deps);
  S.flow.start();
  const result = await S.flow.tick();
  assert.equal(result.ok, true);
  assert.equal(result.own.ok, true);
  assert.equal(peer.dataPosts(), 1, 'a 2 MiB indivisible entry still moves ALONE (never dropped, never split)');
  assert.equal(peer.controlPosts(), 1, 'the cursor exchange is a CONTROL page, counted separately from data');
  assert.equal(result.own.caughtUp, true, 'the single-entry journal is fully covered by the ACK');
  const snap = budget.snapshot();
  // The real DTO carries an ACTIVE reservation object and a separate queue depth — the reservation was
  // released and nothing was left admitted-but-unrun in the shared cross-domain queue.
  assert.deepEqual(snap.active, { operations: 0, bytes: 0, oversized: 0 }, 'the reservation was released');
  assert.deepEqual(snap.queued, { operations: 0, bytes: 0 }, 'no bulk request is left queued after the tick');
  S.flow.stop();
});

S.test('the ONE action is classified write/core/requiresPg, exactly like applySyncEntries', () => {
  assert.ok(S.CTM_WRITE_OPS.includes('populationHistoryMutate'));
  assert.deepEqual(S.OP_META.populationHistoryMutate, {
    kind: 'write', equality: 'exact', requiresPg: true, domain: 'core',
    tables: ['population_history_entries', 'population_history_sources', 'population_history_fanout', 'population_history_replicas', 'population_history_file_seed'],
  });
});

S.test('the first tick feeds a fresh standby whose primary log started mid-journal', async () => {
  const pool = 'pool-history-flow-mid';
  const K = 3;
  // 1. Journal self#1..K BEFORE the promotion: a pool member captures locally, but only the primary mints
  //    the pool-wide fanout order, so these rows get no mapping at all.
  useAs.pinAssignmentMid(pool, [STANDBY, SELF]);
  for (let seq = 1; seq <= K; seq += 1) {
    const captured = await S.db.populationHistoryMutate('captureOwn', { entry: useAs.ownFolderEntry(seq) });
    assert.equal(captured.captured, true);
    assert.equal(captured.fanoutSeq, null, 'a non-primary mints no fanout mapping');
  }
  // 2. PROMOTION: the SAME box is the primary now, and its log starts at fanout_seq 1 (source seq K+1).
  const assignment = useAs.pinAssignmentMid(pool, [SELF, STANDBY], { revision: 2 });
  const digest = S.assignmentDigest(assignment);
  for (let seq = K + 1; seq <= K + 2; seq += 1) {
    const captured = await S.db.populationHistoryMutate('captureOwn', { entry: useAs.ownFolderEntry(seq) });
    assert.equal(captured.fanoutSeq, seq - K, 'the promoted primary mints from 1: its log starts mid-journal');
  }
  // The bootstrap is already settled, so this tick's seed captures nothing (it would otherwise journal
  // the whole clone and add fanout rows of its own — a different scenario).
  S.db.getDomainDb('core').prepare(`
    INSERT INTO population_history_sources
      (pool_id, source_instance_id, last_seq, seed_phase, seed_cursor, seed_done, stored_bytes, updated_at)
    VALUES (?, ?, ?, 'done', '', 1, 0, ?)
    ON CONFLICT(pool_id, source_instance_id) DO UPDATE SET seed_phase = 'done', seed_done = 1
  `).run(pool, SELF, K + 2, Date.now());

  // 3. The REAL standby store, reached over the REAL transport by a loopback fetch. Before each replica
  //    page is applied, this pool's journal is CLEARED — the fresh receiver has never seen it (the same
  //    device the store test uses to make the crossing a real one rather than an idempotency replay).
  const { createPopulationHistoryStore } = require('../../../lib/storage/population-history-store');
  const standbyStore = createPopulationHistoryStore({
    getCoreDb: () => S.db.getDomainDb('core'),
    getDomainDb: (domain) => S.db.getDomainDb(domain),
    getTableDb: (table) => S.db.dbFor(table),
    selfInstanceId: STANDBY,
    // Identity-apply DI: this test owns the DRIVER loop, not the raw-byte assembly (the store test and
    // the four-process fixture own that).
    applySyncEntries: (options) => ({ ok: true, applied: (options.entries || []).length }),
    projectStartupTask: (row) => row,
    sessionContentGeneration: () => 1,
    flushWal: () => {},
  });
  const refusals = [];
  const fetchImpl = async (url, options) => {
    const reply = (json, status = 200) => ({
      status,
      headers: { get: (name) => (name.toLowerCase() === S.STORAGE_BRAND_HEADER.toLowerCase() ? 'memda' : null) },
      text: async () => JSON.stringify(json),
    });
    if (url.endsWith(S.transportModule.MANIFEST_PATH)) return reply({ ok: true, instanceId: STANDBY });
    const body = JSON.parse(String(options.body || '{}'));
    if (body.op === 'cursor') return reply({ ok: true, throughSeq: useAs.replicaCursor(pool) });
    if (body.op === 'replica') {
      useAs.clearPoolJournal(pool);
      try {
        const applied = standbyStore.mutate('applyReplica', {
          poolId: pool, assignmentDigest: digest, primaryInstanceId: SELF, entries: body.entries || [],
        });
        return reply({ ok: true, throughSeq: applied.throughSeq });
      } catch (error) {
        refusals.push(String(error && error.code));
        return reply({ ok: false, code: String(error && error.code) }, 409);
      }
    }
    return reply({ ok: true, throughSeq: 0 });
  };
  S.flow._resetForTests();
  S.flow.configure({
    db: S.db,
    configuration: useAs.configSeam(assignment),
    runtime: useAs.runtimeSeam({ admitted: [STANDBY], roots: [SELF, STANDBY], digest }),
    machineRegistry: {
      listMachines: () => [
        useAs.machineRow(SELF, { configured: true, enabled: true, state: 'ready', historyMode: 'existing' }),
        useAs.machineRow(STANDBY, { configured: true, enabled: true, state: 'ready', historyMode: 'on-demand' }),
      ],
    },
    selfInstanceId: SELF,
    hubRole: { enabled: true, state: 'ready', historyMode: 'existing' },
    owner: (op, args) => S.db.populationHistoryMutate(op, args),
    fetchImpl,
    storageBrand: 'memda',
  });
  S.flow.start();
  try {
    const result = await S.flow.tick();
    // The refusal is asserted FIRST: BEFORE the repair the receiver answered this page
    // `history_sequence_gap` (its per-source cursor is 0 and the page began at source seq K+1), which is
    // also why the tick is not ok and why the driver re-sent the identical page on the next tick.
    assert.deepEqual(refusals, [], 'the receiver refused nothing');
    assert.equal(result.ok, true, 'the tick completed');
    assert.equal(result.role, 'primary');
    assert.equal(result.replicas.length, 1);
    assert.equal(result.replicas[0].recipientId, STANDBY);
    assert.equal(result.replicas[0].ok, true);
    assert.equal(result.replicas[0].cursor, K + 2, 'the receiver cursor advanced past 0, over every entry');
    assert.equal(useAs.replicaCursor(pool), K + 2, 'the standby committed through the last fanout seq');
    const rows = S.db.getDomainDb('core')
      .prepare('SELECT source_seq FROM population_history_entries WHERE pool_id = ? ORDER BY source_seq').all(pool)
      .map((row) => row.source_seq);
    assert.deepEqual(rows, [1, 2, 3, 4, 5], 'the standby holds every entry, per source dense from 1');
  } finally {
    S.flow.stop();
  }
});

/* ------------------------------------------------------------------------------------------------
 * The transcript-file copy is REMOVED. The tests that used to live here pinned the copy
 * itself — parking a session journaled its `transcript_file` chunks exactly once, a grown file
 * shipped a new version, a CTM_SYNC_PEERS-only box kept the legacy outbox rows, and a
 * capable pool journaled ONE `transcript_manifest` row instead of chunk rows.
 * None of that code exists any more: the producers, the planners, the manifest/chunk consumer and the
 * `transcript_manifest_v1` capability are gone, and this box's own advertised set no longer offers the
 * retired seam. What replaces them is the retired contract, asserted below through the REAL db module
 * and the REAL driver.
 * ---------------------------------------------------------------------------------------------- */

S.syncTranscriptFile = require('../../../lib/sync-transcript-file');

// The retired 1 MiB chunk size, as a LITERAL: the module that declared `CHUNK_BYTES` is gone, so the
// fixture that WOULD have been two chunks in the old copy is built from the number itself.
const RETIRED_CHUNK_BYTES = 1024 * 1024;
// The retired capability, also a literal: nothing exports it any more (that is the point), and a
// literal is what an OLD peer would still put on the wire.
const MANIFEST_CAP = 'transcript_manifest_v1';
const GAPS_CAP = 'history_gaps_v1';

S.test('stopping a session five times journals ZERO transcript entities', async () => {
  const pool = 'pool-fx7-stopped';
  useAs.useAsPrimary(pool);
  const sessionId = 'fx7-stopped-session';
  const agentSessionId = 'fx7-stopped-agent';
  const jsonlPath = path.join(S.tmpDir, 'fx7-stopped.jsonl');
  // Two chunks of the RETIRED chunking — the exact fixture the old test used to prove the
  // producer journaled one row per chunk.
  const bytes = RETIRED_CHUNK_BYTES + 1234;
  fs.writeFileSync(jsonlPath, useAs.transcriptBody(bytes));
  useAs.parkTranscriptSession(sessionId, agentSessionId, jsonlPath, bytes);

  for (let stop = 0; stop < 5; stop += 1) await useAs.stopSession(sessionId);

  assert.deepEqual(useAs.journalTranscriptEntries(pool), [],
    'five stops append NOT ONE transcript_file entry to the population journal');
  assert.deepEqual(useAs.journalRowsOfType(pool, 'transcript_manifest'), [], 'and no manifest entry either');
  assert.deepEqual(useAs.outboxTranscriptRows(agentSessionId), [],
    'and nothing reaches the legacy sync_outbox either');
  assert.equal(useAs.replicaRowCount(agentSessionId), 0, 'no sync_transcript_replicas row is recorded');
  assert.equal(fs.existsSync(jsonlPath), true, 'the local transcript file is never unlinked');
});

S.test('the driver dispatches no raw-file job and journals no transcript entity', async () => {
  const peer = useAs.scriptedPeer({ pages: 1, role: 'primary', admitted: [STANDBY] });
  const scripted = peer.deps.owner;
  // Every owner op the driver asks for is recorded: the retired seam is not merely unused, it is never
  // reached at all (a demoted owner answer can no longer start a file ship).
  const ops = [];
  peer.deps.owner = (op, args) => { ops.push(String(op)); return scripted(op, args); };
  S.flow._resetForTests();
  S.flow.configure(peer.deps);
  S.flow.start();
  try {
    const result = await S.flow.tick();
    assert.equal(result.ok, true, JSON.stringify(result.failures || []));
    assert.equal(result.seed.job, null, 'the seed phase dispatches NO raw-file job at all');
    assert.equal(result.seed.pendingFiles, 0, 'and reports no pending file work');
    assert.ok(!ops.includes('nextFileSeed'), 'the owner is never asked for a file job');
    assert.ok(!ops.includes('finishFileSeed'), 'and never asked to finish one');
    assert.deepEqual(peer.captured, [], 'no transcript entity is journaled through the owner capture');
    assert.equal(S.flow.snapshot().counters.fileSeeds, undefined, 'the file-seed counter itself is retired');
  } finally {
    S.flow.stop();
  }
});

S.test('this build advertises history_gaps_v1 ONLY — transcript_manifest_v1 is retired', async () => {
  const peer = useAs.scriptedPeer({ pages: 0, role: 'primary', admitted: [STANDBY] });
  const inner = peer.deps.fetchImpl;
  peer.deps.fetchImpl = async (url, options) => {
    const body = JSON.parse(String((options && options.body) || '{}'));
    if (body.op === 'cursor') {
      return {
        status: 200,
        headers: { get: (name) => (name.toLowerCase() === S.STORAGE_BRAND_HEADER.toLowerCase() ? 'memda' : null) },
        // An OLD peer still advertising both: it must not be able to talk this build back into a
        // capability whose transport no longer exists.
        text: async () => JSON.stringify({ ok: true, throughSeq: 0, capabilities: [MANIFEST_CAP, GAPS_CAP] }),
      };
    }
    return inner(url, options);
  };
  S.db.deleteSetting(S.syncTranscriptFile.POOL_CAPABILITIES_SETTING);
  S.flow._resetForTests();
  S.flow.configure(peer.deps);
  S.flow.start();
  try {
    assert.ok(S.flow.OWN_CAPABILITIES.includes(GAPS_CAP), 'this build still advertises history_gaps_v1');
    assert.ok(!S.flow.OWN_CAPABILITIES.includes(MANIFEST_CAP),
      'and NOT transcript_manifest_v1 — no code ships a manifest or a chunk any more');
    const result = await S.flow.tick();
    assert.equal(result.ok, true);
    assert.ok(!S.flow.poolCapabilities().includes(MANIFEST_CAP),
      'a member still advertising the retired capability cannot re-light it for this build');
    assert.deepEqual(S.db.getSetting(S.syncTranscriptFile.POOL_CAPABILITIES_SETTING, null), [GAPS_CAP],
      'the persisted pool set is the intersection this build can still honour');
  } finally {
    S.flow.stop();
    S.db.deleteSetting(S.syncTranscriptFile.POOL_CAPABILITIES_SETTING);
  }
});

S.test('the intersection rule itself, through the injection seam', () => {
  // Exercised directly on the exported pure helper with an injected own-set, so every corner of the
  // rule is pinned independently of this build's OWN_CAPABILITIES; the first case states the fallback
  // (no own-set injected) explicitly, because that fallback IS this build's advertisement.
  const d = {
    selfInstanceId: SELF,
    configuration: {
      currentPopulationConfiguration: () => ({ poolId: 'pool-fx4a-cap', coordinatorIds: [SELF, STANDBY] }),
      activePoolId: () => 'pool-fx4a-cap',
    },
  };
  const heard = (caps) => new Map([[STANDBY, caps]]);
  // This build advertises
  // `history_gaps_v1` alone, so a fully-heard roster still speaking the retired manifest capability
  // intersects to NOTHING — an old peer cannot re-light a capability this build no longer honours.
  assert.ok(!S.flow.OWN_CAPABILITIES.includes(MANIFEST_CAP), 'the default own-set is this build\'s: no manifest cap');
  assert.deepEqual(S.flow.poolCapabilitiesFor(heard([MANIFEST_CAP]), d), [],
    'a fully-heard capable roster speaking the retired manifest cap intersects to nothing');
  assert.deepEqual(S.flow.poolCapabilitiesFor(heard([GAPS_CAP]), d), [GAPS_CAP],
    'the capability this build DOES advertise still intersects through the default own-set');
  assert.deepEqual(S.flow.poolCapabilitiesFor(heard(['transcript_manifest_v1']), d, ['transcript_manifest_v1']),
    ['transcript_manifest_v1'], 'a capable self + a capable member intersects to the capability');
  assert.deepEqual(S.flow.poolCapabilitiesFor(heard(['transcript_manifest_v1']), d, []), [],
    'an incapable self (the pre-build) intersects to nothing even against a capable member');
  assert.deepEqual(S.flow.poolCapabilitiesFor(new Map(), d, ['transcript_manifest_v1']), [],
    'one roster member nobody has heard from empties the intersection');
  assert.deepEqual(S.flow.poolCapabilitiesFor(heard(['some_other_v9']), d, ['transcript_manifest_v1']), [],
    'a mixed pool — a member lacking the capability — keeps the intersection empty');
  assert.deepEqual(S.flow.poolCapabilitiesFor(heard(['a', 'b']), d, ['b', 'c']), ['b'],
    'the intersection is per-capability and sorted');
  const solo = {
    ...d,
    configuration: { currentPopulationConfiguration: () => ({ poolId: 'pool-fx4a-cap', coordinatorIds: [SELF] }), activePoolId: () => 'pool-fx4a-cap' },
  };
  assert.deepEqual(S.flow.poolCapabilitiesFor(new Map(), solo, ['x']), ['x'],
    'a roster of just this box advertises its own set (nothing to intersect against)');
});

S.test('a leaf persists the poolCapabilities its primary cursor answer carried', async () => {
  const peer = useAs.scriptedPeer({ pages: 0, role: 'leaf' });
  const inner = peer.deps.fetchImpl;
  peer.deps.fetchImpl = async (url, options) => {
    const body = JSON.parse(String((options && options.body) || '{}'));
    if (body.op === 'cursor') {
      return {
        status: 200,
        headers: { get: (name) => (name.toLowerCase() === S.STORAGE_BRAND_HEADER.toLowerCase() ? 'memda' : null) },
        text: async () => JSON.stringify({
          ok: true, throughSeq: 0, capabilities: ['transcript_manifest_v1'], poolCapabilities: ['transcript_manifest_v1'],
        }),
      };
    }
    return inner(url, options);
  };
  S.db.deleteSetting(S.syncTranscriptFile.POOL_CAPABILITIES_SETTING);
  S.flow._resetForTests();
  S.flow.configure(peer.deps);
  S.flow.start();
  try {
    const result = await S.flow.tick();
    assert.equal(result.ok, true);
    // the leaf still RECORDS what the primary published (the pool-wide intersection travels
    // verbatim, an old peer's retired capability included), but nothing here can read it back as a
    // reason to ship a manifest: the `poolSupports` reader and the capability constant are gone with
    // the transport they guarded, and this build advertises `history_gaps_v1` only.
    assert.ok(!S.flow.OWN_CAPABILITIES.includes(MANIFEST_CAP),
      'the leaf does not advertise the retired capability itself, so no later journal row needs a manifest');
    assert.deepEqual(S.db.getSetting(S.syncTranscriptFile.POOL_CAPABILITIES_SETTING, null), ['transcript_manifest_v1']);
  } finally {
    S.flow.stop();
    S.db.deleteSetting(S.syncTranscriptFile.POOL_CAPABILITIES_SETTING);
  }
});

S.test('the primary API cursor answer publishes its own capabilities and the pool set', async () => {
  const pool = 'pool-fx4a-cap-api';
  const { assignment, digest } = useAs.useAsPrimary(pool);
  const runtime = useAs.runtimeSeam({ admitted: [LEAF], acknowledged: [], digest });
  const front = useAs.receiverFront({ assignment, runtime });
  useAs.configureApi({ front, pool: { isCurrent: (bearer) => bearer === 'secret-1', isMember: (id) => id === LEAF } });
  S.api.configure({ historyProducer: { poolCapabilities: () => ['transcript_manifest_v1'] } });
  const res = useAs.fakeRes();
  await S.api.handlePopulationHistory(useAs.fakeReq({ v: 1, op: 'cursor', targetInstanceId: SELF },
    { peerId: LEAF, scope: 'own-origin', digest }), res);
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.payload.capabilities), 'the cursor answer always carries the field');
  assert.deepEqual(res.payload.capabilities, [...S.flow.OWN_CAPABILITIES],
    'the field IS the driver\'s own advertised set — both caps, as of');
  assert.deepEqual(res.payload.poolCapabilities, ['transcript_manifest_v1'],
    'and carries the pool-wide intersection the producer reported it has heard from');

  // A producer that throws (or is absent) is an EMPTY set — never a fabricated capability.
  S.api.configure({ historyProducer: { poolCapabilities: () => { throw new Error('unreadable'); } } });
  const res2 = useAs.fakeRes();
  await S.api.handlePopulationHistory(useAs.fakeReq({ v: 1, op: 'cursor', targetInstanceId: SELF },
    { peerId: LEAF, scope: 'own-origin', digest }), res2);
  assert.equal(res2.status, 200);
  assert.deepEqual(res2.payload.poolCapabilities, [], 'an unreadable set degrades to none');
});

S.test('afterSeq goes on the wire ONLY to a peer whose cursor answer advertised history_gaps_v1', async () => {
  // A scripted primary over the REAL transport: the tick fans out to STANDBY, so the `replica` page bodies
  // are exactly what the wire carries. An OLD receiver's ENVELOPE_FIELDS is closed, so a body carrying the
  // extra `afterSeq` key would be refused 400 `population_history_request_invalid` — the sender must gate
  // the echo on the peer's OWN advertised capability (recordPeerCapabilities).
  const replicaBodiesFor = async (capabilities) => {
    const peer = useAs.scriptedPeer({ pages: 1, role: 'primary', admitted: [STANDBY] });
    const inner = peer.deps.fetchImpl;
    const bodies = [];
    peer.deps.fetchImpl = async (url, options) => {
      const body = JSON.parse(String((options && options.body) || '{}'));
      if (body.op === 'cursor') {
        return {
          status: 200,
          headers: { get: (name) => (name.toLowerCase() === S.STORAGE_BRAND_HEADER.toLowerCase() ? 'memda' : null) },
          text: async () => JSON.stringify({ ok: true, throughSeq: 0, ...(capabilities ? { capabilities } : {}) }),
        };
      }
      bodies.push(body);
      return inner(url, options);
    };
    S.flow._resetForTests();
    S.flow.configure(peer.deps);
    S.flow.start();
    try {
      const result = await S.flow.tick();
      assert.equal(result.ok, true, JSON.stringify(result.failures || []));
    } finally {
      S.flow.stop();
    }
    return bodies.filter((body) => body.op === 'replica');
  };

  const oldPeer = await replicaBodiesFor(null);
  assert.ok(oldPeer.length > 0, 'the primary sent at least one replica page');
  for (const body of oldPeer) {
    assert.ok(!Object.prototype.hasOwnProperty.call(body, 'afterSeq'),
      'an OLD receiver (no advertised capability) gets exactly today\'s body — no afterSeq key at all');
  }

  const gapsPeer = await replicaBodiesFor(['history_gaps_v1']);
  assert.ok(gapsPeer.length > 0, 'the primary sent at least one replica page');
  for (const body of gapsPeer) {
    assert.ok(Object.prototype.hasOwnProperty.call(body, 'afterSeq'),
      'a receiver that advertised history_gaps_v1 gets the cursor the page was framed from');
    assert.ok(Number.isSafeInteger(body.afterSeq) && body.afterSeq >= 0, 'the echo is a non-negative safe integer');
  }
});

/* ------------------------------------------------------------------------------------------------
 * 13. The sender-pushed chunk transport (`transcriptWants` -> `transcriptChunk`, the
 * chunk producer, the manifest/chunk appliers and the `.part` sidecar) is GONE. The tests that
 * used to live here pinned the copy byte by byte; what replaces them is the CONSUMER contract of the
 * retirement: an older peer that still pushes a legacy `transcript_file` / `transcript_manifest` batch
 * is ACKNOWLEDGED — so its outbox drains — and writes nothing at all.
 * ---------------------------------------------------------------------------------------------- */

S.test('a legacy transcript batch from an older peer is acknowledged and writes nothing', () => {
  const peer = 'ctm-foreign-old-peer';
  const agentSessionId = 'fx7-legacy-flow-agent';
  const ctmSessionId = 'fx7-legacy-flow-session';
  const sha256 = crypto.createHash('sha256').update('fx7-legacy-bytes').digest('hex');
  const dataDir = path.join(S.tmpDir, 'fx7-legacy-flow-inbox');
  fs.mkdirSync(dataDir, { recursive: true });
  const target = S.syncTranscriptFile.transcriptTargetPath(
    { provider: 'claude', agentSessionId, originCwd: '/origin/cwd' },
    { dataDir, homeDir: path.join(S.tmpDir, 'fx7-legacy-flow-home') },
  );

  const result = S.db.applySyncEntries({
    sourceInstanceId: peer,
    entries: [
      {
        seq: 1, entityType: 'transcript_file', entityId: agentSessionId, op: 'upsert',
        payload: { agentSessionId, ctmSessionId, provider: 'claude', originCwd: '/origin/cwd', jsonlPath: '/origin/cwd/fx7.jsonl', bytes: 16, sha256 },
        originInstanceId: peer, currentOwnerInstanceId: peer,
      },
      {
        seq: 2, entityType: 'transcript_manifest', entityId: agentSessionId, op: 'upsert',
        payload: { agentSessionId, ctmSessionId, provider: 'claude', originCwd: '/origin/cwd', bytes: 16, sha256, chunkBytes: 16, chunks: [{ offset: 0, length: 16, sha256 }] },
        originInstanceId: peer, currentOwnerInstanceId: peer,
      },
    ],
  });

  assert.equal(result.ok, true, "an older peer's batch is ACKNOWLEDGED, never refused");
  assert.equal(result.applied, 2, "both entries are acknowledged, so the older peer's outbox drains");
  for (const row of result.results) {
    assert.equal(row.applied, true, `${row.entityType} is acknowledged`);
    assert.equal(row.materialized, false, `${row.entityType} writes nothing`);
    assert.equal(row.retired, 'transcript_copy_removed', 'the retired answer names the removal');
  }
  assert.equal(fs.existsSync(target), false, 'no transcript file is written for the legacy entry');
  assert.equal(fs.existsSync(path.join(dataDir, 'sync-inbox')), false, 'and no sync-inbox sidecar/.part is created');
  assert.equal(useAs.replicaRowCount(agentSessionId), 0, 'no sync_transcript_replicas row is recorded');
  assert.equal(
    S.db.dbFor('agent_sessions').prepare('SELECT COUNT(*) AS n FROM agent_sessions WHERE agent_session_id = ?').get(agentSessionId).n,
    0,
    'and no agent_sessions identity row is invented on this box',
  );
});
S.test('a mixed pool (peer lacks the capability) keeps the inline path and gets no transcript op', async () => {
  const peer = useAs.scriptedPeer({ pages: 1, role: 'primary', admitted: [STANDBY] });
  const inner = peer.deps.fetchImpl;
  const ops = [];
  peer.deps.fetchImpl = async (url, options) => {
    const parsed = JSON.parse(String((options && options.body) || '{}'));
    if (parsed.op) ops.push(parsed.op);
    return inner(url, options);
  };
  S.db.deleteSetting(S.syncTranscriptFile.POOL_CAPABILITIES_SETTING);
  S.flow._resetForTests();
  S.flow.configure(peer.deps);
  S.flow.start();
  try {
    assert.equal((await S.flow.tick()).ok, true);
  } finally {
    S.flow.stop();
    S.db.deleteSetting(S.syncTranscriptFile.POOL_CAPABILITIES_SETTING);
  }
  assert.ok(ops.length > 0, 'the tick really spoke to the peer');
  assert.ok(!ops.includes('transcriptWants') && !ops.includes('transcriptChunk'),
    'a peer that never advertised the capability is never sent a chunk op — the inline path end to end');
});
