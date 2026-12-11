'use strict';

// The usage ledger and health record must be
// stamped from the RESOLVED ROUTE (the model_providers row Memda actually
// selected), not from the adapter's literal `response.provider` string. Rows
// were stamped `provider_type='openai'` for turns actually served by an
// anthropic integration behind Portkey, because the
// ledger read `response.provider` (the adapter's own literal identity, see
// llm/openai.js:108) instead of the selected route's type/id.

const { before, beforeEach, after, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const brain = require('../brain');
const chatModule = require('../chat');
const providerAvailability = require('../llm/provider-availability').default;
const { ensureUsageSchema, createUsageStore } = require('@memda/shared/usage-store');
const { ensureUsageReportingSchema } = require('@memda/shared/usage-reporting-schema');
const { createAtomicUsageWriter } = require('@memda/shared/usage-atomic-writer');
const { createUsageJournal } = require('@memda/shared/usage-journal');
const { startRuntimeUsageDelivery } = require('../lib/runtime-usage-delivery');
const runtimeExecutionContext = require('../lib/runtime-execution-context');
const {
  createProducerUsageDelivery,
  startDefaultUsageDelivery,
  enqueueDefaultUsage,
  closeDefaultUsageDelivery,
  processStartToken,
  processStartTokenSync,
} = require('../llm/usage-delivery');

let testDir;
let previousEmbeddedBrainOverride;

before(() => {
  previousEmbeddedBrainOverride = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM || '1';
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ledger-route-identity-'));
  brain.initDb(path.join(testDir, 'brain.db'));
  brain.setOwner('name', 'Test User');
});

beforeEach(() => {
  chatModule._setClient(null);
  brain.setKv('service_alerts', JSON.stringify([]));
  brain.setKv('provider_health_status', JSON.stringify({}));
  brain.setKv('provider_model_circuit_breakers', JSON.stringify({}));
  providerAvailability.clear();
  const db = brain.getDb();
  db.prepare('DELETE FROM model_defaults').run();
  db.prepare('DELETE FROM model_registry').run();
  db.prepare('DELETE FROM model_providers').run();
  db.prepare("DELETE FROM model_usage_ledger WHERE source = 'memda.chat'").run();
});

after(() => {
  chatModule._setClient(null);
  providerAvailability.clear();
  if (previousEmbeddedBrainOverride === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousEmbeddedBrainOverride;
  try { brain.closeDb(); } catch { /* expected: best-effort teardown */ }
  try { fs.rmSync(testDir, { recursive: true, force: true }); } catch { /* expected: best-effort teardown */ }
});

test('ledger stamps the selected route identity, not the adapter literal', async () => {
  // The registry row is type 'anthropic' with a distinct provider_id — this
  // is the route Memda actually SELECTED for this turn.
  brain.saveSetupProvider({
    id: 'anthropic-portkey-x',
    name: 'Anthropic via Portkey',
    type: 'anthropic',
    apiKeyEncrypted: 'unit-anthropic-key',
    model: 'claude-haiku-4-5-20251001',
  });

  // The stub client is the OpenAI-compatible adapter (llm/openai.js:108
  // always returns provider:'openai' — a legitimate adapter identity, not
  // the route). It answers on behalf of the anthropic route above.
  chatModule._setClient({
    type: 'openai',
    async chat() {
      return {
        content: 'Hello from the served adapter.',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { input: 12, output: 4 },
        model: 'claude-haiku-4-5-20251001',
        provider: 'openai',
      };
    },
  });

  await chatModule.chat('hello', {
    session_id: 'ledger-route-identity-test',
    channel: 'memda',
    provider: 'anthropic',
    model: 'claude-haiku-4-5-20251001',
    disableProviderFallback: true,
  });

  const rows = brain.listModelUsageLedger({ source: 'memda.chat' })
    .filter((row) => row.session_id === 'ledger-route-identity-test');
  assert.ok(rows.length >= 1, 'expected a ledger row for this chat turn');
  const row = rows[rows.length - 1];
  assert.equal(row.provider_type, 'anthropic');
  assert.equal(row.provider_id, 'anthropic-portkey-x');
});

// chat.js's recordUsageLedger used to call routeGroupAttribution(response)
// twice for a single ledger write — once directly (to stamp providerId) and
// once again inside routeGroupLedgerMetadata (to stamp served_target_index/
// served_provider_id in `metadata`). routeGroupLedgerMetadata now takes the
// already-computed attribution as a parameter instead of recomputing it.
// Drive a real chat() turn through a Portkey-kind route group (two portkey
// integration rows behind one gateway, same shape as route-groups.test.js's
// seedFixture/generateRouteGroups) and spy on the route-groups module's
// exported attributionFromResponse to prove it runs exactly once per turn.
test('routeGroupAttribution runs exactly once per recordUsageLedger call', async () => {
  const { upsertRouteGroup, attributionFromResponse: originalAttributionFromResponse } = require('../llm/route-groups');
  const routeGroupsModule = require('../llm/route-groups');
  const GATEWAY_ID = 'portkey-gateway-ledger-s3';
  const ROW_A = 'portkey-int-ledger-s3-a';
  const ROW_B = 'portkey-int-ledger-s3-b';

  brain.upsertModelProvider({
    id: GATEWAY_ID,
    name: `Portkey Gateway (${GATEWAY_ID})`,
    type: 'portkey_gateway',
    baseUrl: 'https://data-plane.example.com/v1',
    apiKeyEncrypted: 'wk-key',
    enabled: 1,
  });
  for (const [id, slug] of [[ROW_A, 's3-a'], [ROW_B, 's3-b']]) {
    brain.upsertModelProvider({
      id,
      name: `openai (${slug})`,
      type: 'openai',
      baseUrl: 'https://data-plane.example.com/v1',
      apiKeyEncrypted: 'wk-key',
      customHeaders: JSON.stringify({ 'x-portkey-provider': `@${slug}` }),
      enabled: 1,
    });
    brain.setKv(`portkey_integration:${id}`, JSON.stringify({ gateway_id: GATEWAY_ID, slug, created_at: '2026-01-01T00:00:00.000Z' }));
    brain.upsertModelRegistryEntry({
      id: `${id}:gpt-5.6-sol-s3`,
      providerId: id,
      modelId: 'gpt-5.6-sol-s3',
      displayName: 'gpt-5.6-sol-s3',
      capabilities: ['chat'],
      enabled: true,
      source: 'portkey',
      gatewayType: 'portkey',
      verificationStatus: 'live',
    });
  }
  upsertRouteGroup(brain, {
    vendorType: 'openai',
    modelId: 'gpt-5.6-sol-s3',
    strategy: { mode: 'loadbalance' },
    targets: [{ provider_row_id: ROW_A, weight: 1 }, { provider_row_id: ROW_B, weight: 1 }],
  }, { source: 'user' });

  let attributionCalls = 0;
  routeGroupsModule.attributionFromResponse = (...args) => {
    attributionCalls += 1;
    return originalAttributionFromResponse(...args);
  };
  try {
    chatModule._setClient({
      type: 'openai',
      async chat() {
        return {
          content: 'Hello from the route group.',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { input: 12, output: 4 },
          model: 'gpt-5.6-sol-s3',
          provider: 'openai',
          headers: { 'x-portkey-last-used-option-index': 'config.targets[0]' },
        };
      },
    });

    await chatModule.chat('hello', {
      session_id: 'ledger-route-group-s3-test',
      channel: 'memda',
      provider: 'openai',
      model: 'gpt-5.6-sol-s3',
      disableProviderFallback: true,
    });
  } finally {
    routeGroupsModule.attributionFromResponse = originalAttributionFromResponse;
  }

  const rows = brain.listModelUsageLedger({ source: 'memda.chat' })
    .filter((row) => row.session_id === 'ledger-route-group-s3-test');
  assert.ok(rows.length >= 1, 'expected a ledger row for this chat turn');
  assert.equal(attributionCalls, rows.length, 'attributionFromResponse must run exactly once per recordUsageLedger call, not twice');
});

test('recordCodingProviderFailure prefers the served candidate\'s row id over a bare client id', () => {
  const healthState = require('../llm/provider-health-state');
  const recorded = [];
  const original = healthState.recordProviderHealthStatus;
  healthState.recordProviderHealthStatus = (payload) => { recorded.push(payload); };
  try {
    const orchestrator = require('../coding-orchestrator');
    // The resilient default client (llm/default-fallback.js annotateErrWithCandidate)
    // stamps providerId/providerType on the thrown error for the candidate
    // that actually failed — this is what the health record must key off,
    // not `provider?.id`, which is '' for a bare client with no DB row.
    const err = Object.assign(new Error('anthropic error: model not found'), {
      status: 404,
      providerId: 'anthropic-portkey-x',
      providerType: 'anthropic',
    });
    orchestrator._test.recordCodingProviderFailure(err, {
      provider: { type: 'anthropic' },
      model: 'claude-haiku-4-5-20251001',
      source: 'coding-agent-stream',
    });
    assert.ok(recorded.length >= 1, 'expected a health record call');
    const call = recorded[recorded.length - 1];
    assert.equal(call.provider_id, 'anthropic-portkey-x');
  } finally {
    healthState.recordProviderHealthStatus = original;
  }
});

function producerObservation(index) {
  const identity = `producer-fixture-${index}`;
  return {
    id: identity,
    source: 'producer-fixture',
    source_record_id: identity,
    attempt_id: identity,
    observation_type: 'attempt',
    revision: 1,
    session_id: 'producer-session',
    usage_final: true,
    occurred_at: '2026-09-27T00:00:00Z',
    observed_at: '2026-09-27T00:00:00Z',
    usage: { input_total: 1, output_total: 1, cache_read_input: 0, cache_write_input: 0 },
  };
}

function producerDestination() {
  const db = new Database(':memory:');
  ensureUsageSchema(db);
  ensureUsageReportingSchema(db);
  const store = createUsageStore(db, { owner: 'memda' });
  return { db, store };
}

test('producer journal v0 migrates entries, fences, and metadata through the registered PRAGMA ladder', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-producer-journal-migration-'));
  const dbPath = path.join(directory, 'brain.db');
  const producerId = 'journal-migration-fixture';
  const journalPath = path.join(directory, 'usage-journals', `usage-${process.pid}-${producerId}.sqlite`);
  fs.mkdirSync(path.dirname(journalPath), { recursive: true });
  const legacy = new Database(journalPath);
  try {
    legacy.exec(`
      CREATE TABLE usage_journal_entries (
        journal_id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL,
        source TEXT NOT NULL, source_record_id TEXT NOT NULL, revision INTEGER NOT NULL,
        session_id TEXT, prompt_id TEXT, content_generation INTEGER,
        payload_json TEXT, payload_hash TEXT NOT NULL, payload_bytes INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', reason TEXT, committed_at TEXT NOT NULL,
        next_attempt_at TEXT, failure_count INTEGER NOT NULL DEFAULT 0,
        UNIQUE(owner, source, source_record_id, revision)
      );
      CREATE INDEX idx_usage_journal_pending ON usage_journal_entries(owner,state,journal_id);
      CREATE TABLE usage_journal_fences (
        owner TEXT NOT NULL, session_id TEXT NOT NULL, prompt_id TEXT NOT NULL,
        content_generation INTEGER, fenced_at TEXT NOT NULL,
        PRIMARY KEY(owner,session_id,prompt_id)
      );
    `);
    legacy.prepare("INSERT INTO usage_journal_entries (owner,source,source_record_id,revision,payload_hash,payload_bytes,committed_at) VALUES (?,?,?,?,?,?,?)")
      .run(`memda:${producerId}`, 'legacy', 'entry-1', 1, 'legacy-hash', 1, '2026-09-27T00:00:00.000Z');
    legacy.prepare('INSERT INTO usage_journal_fences (owner,session_id,prompt_id,content_generation,fenced_at) VALUES (?,?,?,?,?)')
      .run(`memda:${producerId}`, 'legacy-session', 'legacy-prompt', 7, '2026-09-27T00:00:00.000Z');
    assert.equal(legacy.pragma('user_version', { simple: true }), 0);
  } finally { legacy.close(); }

  const first = createProducerUsageDelivery({ dbPath, producerId, autoStart: false, record: async () => ({ inserted: 0, duplicates: 0, conflicts: [] }) });
  try {
    const migrated = new Database(journalPath, { readonly: true });
    try {
      assert.equal(migrated.pragma('user_version', { simple: true }), 1);
      assert.equal(migrated.prepare("SELECT source_record_id FROM usage_journal_entries WHERE source='legacy'").get().source_record_id, 'entry-1');
      assert.equal(migrated.prepare("SELECT content_generation FROM usage_journal_fences WHERE session_id='legacy-session'").get().content_generation, 7);
      assert.deepEqual(migrated.prepare('SELECT producer_id, owner_pid FROM usage_journal_metadata WHERE id=1').get(), { producer_id: producerId, owner_pid: process.pid });
    } finally { migrated.close(); }
  } finally { await first.close(); }

  const reopened = createProducerUsageDelivery({ dbPath, producerId, autoStart: false, record: async () => ({ inserted: 0, duplicates: 0, conflicts: [] }) });
  await reopened.close();

  const ahead = new Database(journalPath);
  try {
    ahead.pragma('user_version = 2');
    assert.throws(() => createUsageJournal(ahead), { code: 'BRAIN_SCHEMA_AHEAD' });
  } finally {
    ahead.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('producer recovery adopts an orphan journal in bounded batches exactly once', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-producer-recovery-'));
  const dbPath = path.join(directory, 'brain.db');
  const destination = producerDestination();
  const old = createProducerUsageDelivery({
    dbPath,
    producerId: 'old-fixture',
    autoStart: false,
    record: async () => { throw new Error('offline'); },
  });
  try {
    assert.equal(old.enqueueObservations(Array.from({ length: 201 }, (_, index) => producerObservation(index))).accepted, 201);
    await old.drain();
    await old.close();

    const batches = [];
    const next = createProducerUsageDelivery({
      dbPath,
      producerId: 'new-fixture',
      autoStart: false,
      record: async (rows) => {
        batches.push(rows);
        return destination.store.recordObservations(rows);
      },
    });
    try {
      await next.recoverOrphans();
      await next.recoverOrphans();
      await next.recoverOrphans();
      assert.equal(destination.store.listObservations({ sessionId: 'producer-session', limit: 500 }).observations.length, 201);
      assert.equal(batches.reduce((count, rows) => count + rows.length, 0), 201);
      assert.ok(batches.every((rows) => rows.length <= 100));
      assert.ok(batches.every((rows) => Buffer.byteLength(JSON.stringify(rows)) <= 2 * 1024 * 1024));
      // Fully drained with nothing left for reporting: the orphan journal is deleted, not left behind.
      assert.equal(fs.existsSync(old.journalPath), false, 'the drained orphan journal is removed');
      await next.recoverOrphans();
      assert.equal(destination.store.listObservations({ sessionId: 'producer-session', limit: 500 }).observations.length, 201);
    } finally { await next.close(); }
  } finally {
    destination.db.close();
    try { fs.rmSync(directory, { recursive: true, force: true }); } catch { /* best-effort tmp cleanup */ }
  }
});

test('default producer delivery retries only after the owner capability envelope is compatible', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-producer-capability-'));
  const destination = producerDestination();
  const calls = [];
  const contexts = [];
  let version = 1;
  const client = {
    async brainCall(method, args) {
      calls.push(method);
      contexts.push(runtimeExecutionContext.current());
      if (method === 'getUsageAccountingCapabilities') return { result: { usage_schema_version: version, atomic_priced_usage: version === 3, receipt_schema_version: version === 3 ? 3 : 2 } };
      assert.equal(method, 'recordPricedUsageObservations');
      return { result: createAtomicUsageWriter(destination.db, { owner: 'memda' }).recordPricedUsageObservations(args[0]) };
    },
  };
  try {
    const delivery = startRuntimeUsageDelivery({
      dbPath: path.join(directory, 'brain.db'),
      parentBrainOwner: { isAvailable: () => true, brainCall: client.brainCall.bind(client) },
      startDefaultUsageDelivery,
    });
    assert.ok(delivery);
    const controller = new AbortController(); controller.abort();
    runtimeExecutionContext.run({ signal: controller.signal, deadlineAt: 1 }, () => enqueueDefaultUsage([producerObservation('capability')]));
    await delivery.drain();
    assert.ok(calls.every((method) => method === 'getUsageAccountingCapabilities'));
    assert.equal(delivery.health().pending, 1);
    version = 2;
    await delivery.drain();
    assert.ok(calls.every((method) => method === 'getUsageAccountingCapabilities'));
    assert.equal(delivery.health().pending, 1);
    version = 3;
    await delivery.drain();
    assert.equal(calls.filter((method) => method === 'recordPricedUsageObservations').length, 1);
    assert.ok(calls.indexOf('getUsageAccountingCapabilities') < calls.indexOf('recordPricedUsageObservations'));
    assert.equal(delivery.health().pending, 0);
    assert.equal(destination.store.listObservations({ sessionId: 'producer-session' }).observations.length, 1);
    assert.ok(contexts.every((context) => JSON.stringify(context) === '{}'));
  } finally {
    await closeDefaultUsageDelivery();
    destination.db.close();
    try { fs.rmSync(directory, { recursive: true, force: true }); } catch { /* best-effort tmp cleanup */ }
  }
});

test('producer close waits for an in-flight manual orphan recovery', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-producer-close-'));
  const dbPath = path.join(directory, 'brain.db');
  const destination = producerDestination();
  let enteredResolve;
  let releaseResolve;
  const entered = new Promise((resolve) => { enteredResolve = resolve; });
  const release = new Promise((resolve) => { releaseResolve = resolve; });
  const old = createProducerUsageDelivery({ dbPath, producerId: 'old-close-fixture', autoStart: false, record: async () => { throw new Error('offline'); } });
  try {
    old.enqueueObservations([producerObservation('close')]);
    await old.drain();
    await old.close();
    const released = new Database(old.journalPath, { readonly: true });
    try { assert.equal(released.prepare('SELECT owner_pid FROM usage_journal_metadata WHERE id=1').get().owner_pid, -1); } finally { released.close(); }
    const next = createProducerUsageDelivery({
      dbPath,
      producerId: 'new-close-fixture',
      autoStart: false,
      record: async (rows) => {
        enteredResolve();
        await release;
        return destination.store.recordObservations(rows);
      },
    });
    try {
      const recovering = next.recoverOrphans();
      await entered;
      let closeFinished = false;
      const closing = next.close().then(() => { closeFinished = true; });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(closeFinished, false, 'close must await the in-flight manual orphan recovery');
      releaseResolve();
      await Promise.all([recovering, closing]);
      assert.equal(destination.store.listObservations({ sessionId: 'producer-session' }).observations.length, 1);
      // Its one row acknowledged, the orphan journal is deleted rather than left behind.
      assert.equal(fs.existsSync(old.journalPath), false, 'the drained orphan journal is removed');
    } finally { await next.close(); }
  } finally {
    destination.db.close();
    try { fs.rmSync(directory, { recursive: true, force: true }); } catch { /* best-effort tmp cleanup */ }
  }
});

// ---------------------------------------------------------------------------------------------------
// Usage-journal leak (a machine can accumulate many journals, all with 0 rows, some 0-byte files
// that never got a schema). Orphan recovery drained dead producers'
// journals but never removed the file. These cases drive the REAL producer delivery over real SQLite
// journals in a temp dir:
//   - a drained orphan with nothing left for reporting is deleted (main, -wal and -shm);
//   - one holding a rejected_visible row is kept;
//   - schema-less / 0-byte journals are garbage only when their creator pid is dead;
//   - a PID is not liveness: a live pid whose start token differs is an orphan, a live pid with the
//     same token is not.
// ---------------------------------------------------------------------------------------------------

// A pid no test process can hold: above every platform's pid_max, and still a safe integer.
const DEAD_PID = 2 ** 30 + 7;

function orphanObservation(index) {
  const identity = `orphan-cleanup-${index}`;
  return {
    id: identity,
    source: 'orphan-cleanup-fixture',
    source_record_id: identity,
    attempt_id: identity,
    observation_type: 'attempt',
    revision: 1,
    session_id: 'orphan-cleanup-session',
    usage_final: true,
    occurred_at: '2026-09-27T00:00:00Z',
    observed_at: '2026-09-27T00:00:00Z',
    usage: { input_total: 1, output_total: 1, cache_read_input: 0, cache_write_input: 0 },
  };
}

// A v2 destination that accepts every row and returns a complete receipt.
function acceptingRecord(seen) {
  return async (rows) => {
    seen.push(...rows);
    return { inserted: rows.length, duplicates: 0, conflicts: [] };
  };
}

function orphanOffline() { throw new Error('offline'); }

function orphanWorld(t, label) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `memda-orphan-cleanup-${label}-`));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return { directory, dbPath: path.join(directory, 'brain.db'), journals: path.join(directory, 'usage-journals') };
}

function journalFiles(file) {
  return ['', '-wal', '-shm'].filter((suffix) => fs.existsSync(`${file}${suffix}`)).map((suffix) => `${path.basename(file)}${suffix}`);
}

// A closed producer that left `count` pending rows behind (its destination was offline).
async function leaveOrphan(dbPath, producerId, count, options = {}) {
  const old = createProducerUsageDelivery({ dbPath, producerId, autoStart: false, record: async () => orphanOffline(), ...options });
  assert.equal(old.enqueueObservations(Array.from({ length: count }, (_, index) => orphanObservation(`${producerId}-${index}`))).accepted, count);
  await old.drain();
  await old.close();
  return old.journalPath;
}

function setMetadata(file, ownerPid, incarnation) {
  const db = new Database(file);
  try { db.prepare('UPDATE usage_journal_metadata SET owner_pid=?, incarnation=? WHERE id=1').run(ownerPid, incarnation); }
  finally { db.close(); }
}

function readMetadata(file) {
  const db = new Database(file, { readonly: true });
  try { return db.prepare('SELECT owner_pid, incarnation, claimed_by FROM usage_journal_metadata WHERE id=1').get(); }
  finally { db.close(); }
}

test('a drained orphan with nothing left to report is deleted with its sidecars', async (t) => {
  const world = orphanWorld(t, 'drained');
  const orphan = await leaveOrphan(world.dbPath, 'drained-old', 3);
  assert.deepEqual(journalFiles(orphan), [path.basename(orphan)], 'a cleanly closed journal leaves no -wal/-shm');
  // A stray sidecar beside the main file (an unclean close) goes too -- but only after the main file.
  fs.writeFileSync(`${orphan}-shm`, '');
  const seen = [];
  const next = createProducerUsageDelivery({ dbPath: world.dbPath, producerId: 'drained-new', autoStart: false, record: acceptingRecord(seen) });
  try {
    await next.recoverOrphans();
    assert.equal(seen.length, 3, 'every pending row was delivered before the delete');
    assert.deepEqual(journalFiles(orphan), [], 'the drained journal and every sidecar are gone');
    assert.ok(fs.existsSync(next.journalPath), 'the recovering producer never deletes its own journal');
    await next.recoverOrphans();
    assert.equal(seen.length, 3, 'a deleted journal is never delivered twice');
  } finally { await next.close(); }
  assert.ok(fs.existsSync(next.journalPath), 'close never deletes the own journal either');
});

test('a bounded pass that leaves work keeps the journal; the pass that empties it deletes it', async (t) => {
  const world = orphanWorld(t, 'bounded');
  const orphan = await leaveOrphan(world.dbPath, 'bounded-old', 150);
  const seen = [];
  const next = createProducerUsageDelivery({ dbPath: world.dbPath, producerId: 'bounded-new', autoStart: false, record: acceptingRecord(seen) });
  try {
    await next.recoverOrphans();
    assert.equal(seen.length, 100);
    assert.ok(fs.existsSync(orphan), 'pending rows remain, so the journal stays');
    assert.equal(readMetadata(orphan).owner_pid, -1, 'and is released for a later pass');
    await next.recoverOrphans();
    assert.equal(seen.length, 150);
    assert.deepEqual(journalFiles(orphan), []);
  } finally { await next.close(); }
});

test('an orphan holding a rejected_visible row is never deleted', async (t) => {
  const world = orphanWorld(t, 'rejected');
  const old = createProducerUsageDelivery({
    dbPath: world.dbPath, producerId: 'rejected-old', autoStart: false,
    record: async () => { throw Object.assign(new Error('purged'), { code: 'USAGE_PURGED' }); },
  });
  old.enqueueObservations([orphanObservation('rejected')]);
  await old.drain();
  assert.deepEqual([old.health().pending, old.health().rejected], [0, 1]);
  await old.close();
  const next = createProducerUsageDelivery({ dbPath: world.dbPath, producerId: 'rejected-new', autoStart: false, record: acceptingRecord([]) });
  try {
    await next.recoverOrphans();
    assert.ok(fs.existsSync(old.journalPath), 'rejected evidence stays on disk');
    assert.equal(readMetadata(old.journalPath).owner_pid, process.pid, 'held by the live recoverer, so nobody re-adopts it meanwhile');
  } finally { await next.close(); }
});

test('schema-less and 0-byte journals are garbage only when their creator pid is dead', async (t) => {
  const world = orphanWorld(t, 'garbage');
  fs.mkdirSync(world.journals, { recursive: true });
  const deadEmpty = path.join(world.journals, `usage-${DEAD_PID}-dead-empty.sqlite`);
  const deadNoSchema = path.join(world.journals, `usage-${DEAD_PID}-dead-noschema.sqlite`);
  const liveEmpty = path.join(world.journals, `usage-${process.pid}-live-empty.sqlite`);
  fs.writeFileSync(deadEmpty, '');
  fs.writeFileSync(liveEmpty, '');
  const other = new Database(deadNoSchema);
  other.exec('CREATE TABLE unrelated (x INTEGER)');
  other.close();
  fs.writeFileSync(`${deadNoSchema}-wal`, '');
  const next = createProducerUsageDelivery({ dbPath: world.dbPath, producerId: 'garbage-new', autoStart: false, record: acceptingRecord([]) });
  try {
    await next.recoverOrphans();
    assert.deepEqual(journalFiles(deadEmpty), [], 'a 0-byte journal of a dead pid is deleted');
    assert.deepEqual(journalFiles(deadNoSchema), [], 'a schema-less journal of a dead pid is deleted with its sidecar');
    assert.ok(fs.existsSync(liveEmpty), 'a live creator may still be initializing its journal: kept');
  } finally { await next.close(); }
});

test('a PID is not liveness: a live pid with a different start token is an orphan', async (t) => {
  const world = orphanWorld(t, 'reused-pid');
  const ownToken = processStartTokenSync(process.pid);
  if (!ownToken) { t.skip('this platform reports no process start token'); return; }
  assert.equal(await processStartToken(process.pid), ownToken, 'the async and sync readers agree on one process');
  // A journal from an earlier lifetime of the SAME pid (a container restart reuses small pids): the pid
  // is alive -- it is this test process -- but its start token is not the one the journal recorded.
  const reused = await leaveOrphan(world.dbPath, 'reused-old', 2);
  setMetadata(reused, process.pid, `reused-old#${ownToken}-earlier-lifetime`);
  // The same shape with the CURRENT token is a live owner and must be left alone.
  const live = await leaveOrphan(world.dbPath, 'live-old', 2);
  setMetadata(live, process.pid, `live-old#${ownToken}`);
  // A journal written before tokens existed (no '#') falls back to the pid alone: alive, kept.
  const legacy = await leaveOrphan(world.dbPath, 'legacy-old', 2);
  setMetadata(legacy, process.pid, 'legacy-old');

  const seen = [];
  const next = createProducerUsageDelivery({ dbPath: world.dbPath, producerId: 'reused-new', autoStart: false, record: acceptingRecord(seen) });
  try {
    await next.recoverOrphans();
    assert.deepEqual(seen.map((row) => row.source_record_id).sort(), ['orphan-cleanup-reused-old-0', 'orphan-cleanup-reused-old-1']);
    assert.deepEqual(journalFiles(reused), [], 'the stale-lifetime journal was adopted, drained and deleted');
    assert.deepEqual(readMetadata(live), { owner_pid: process.pid, incarnation: `live-old#${ownToken}`, claimed_by: null }, 'a live owner is untouched');
    assert.deepEqual(readMetadata(legacy), { owner_pid: process.pid, incarnation: 'legacy-old', claimed_by: null }, 'a token-less live pid is untouched');
  } finally { await next.close(); }
});

test('a producer records its start token in the incarnation and its own close still releases it', async (t) => {
  const world = orphanWorld(t, 'incarnation');
  const delivery = createProducerUsageDelivery({ dbPath: world.dbPath, producerId: 'incarnation-fixture', startToken: 'ps:fixture-token', autoStart: false, record: acceptingRecord([]) });
  assert.deepEqual(readMetadata(delivery.journalPath), { owner_pid: process.pid, incarnation: 'incarnation-fixture#ps:fixture-token', claimed_by: null });
  await delivery.close();
  assert.equal(readMetadata(delivery.journalPath).owner_pid, -1, 'the close compare-and-set matches the tokened incarnation');
});

// The journal-cleanup meta-test.
// 500 producers start and stop; a tenth of them are left as an EARLIER lifetime of a still-live pid
// (this process's own pid with a stale start token -- the container-restart PID-reuse shape); a few
// 0-byte and schema-less files of a dead pid are left as garbage; three producers stay live. Repeated
// bounded recovery passes must end with ONLY the live journals in the directory.
test('500 producers start and stop with pid reuse: recovery ends with only live journals', async (t) => {
  const world = orphanWorld(t, 'meta');
  const ownToken = processStartTokenSync(process.pid);
  const PRODUCERS = 500;
  for (let index = 0; index < PRODUCERS; index += 1) {
    const producerId = `meta-${index}`;
    const journal = await leaveOrphan(world.dbPath, producerId, 1);
    // An earlier lifetime of a live pid: never closed, its owner pid alive again, the token different.
    if (index % 10 === 0 && ownToken) setMetadata(journal, process.pid, `${producerId}#${ownToken}-earlier-lifetime`);
  }
  for (let index = 0; index < 5; index += 1) fs.writeFileSync(path.join(world.journals, `usage-${DEAD_PID}-meta-empty-${index}.sqlite`), '');
  const noSchema = new Database(path.join(world.journals, `usage-${DEAD_PID}-meta-noschema.sqlite`));
  noSchema.exec('CREATE TABLE unrelated (x INTEGER)');
  noSchema.close();
  const live = [0, 1, 2].map((index) => createProducerUsageDelivery({ dbPath: world.dbPath, producerId: `meta-live-${index}`, autoStart: false, record: async () => orphanOffline() }));
  for (const producer of live) producer.enqueueObservations([orphanObservation(`meta-live-${producer.journalPath.length}`)]);

  const seen = [];
  const recoverer = createProducerUsageDelivery({ dbPath: world.dbPath, producerId: 'meta-recoverer', autoStart: false, record: acceptingRecord(seen) });
  const liveNames = new Set([...live, recoverer].map((producer) => path.basename(producer.journalPath)));
  // A live journal's own -wal/-shm sidecars belong to it; everything else must be gone.
  const leftover = () => fs.readdirSync(world.journals).filter((name) => !liveNames.has(name.replace(/-(wal|shm)$/, '')));
  try {
    // Each pass visits at most MAX_RECOVERY_FILES (16) journals: 507 orphans need about 32 passes.
    for (let pass = 0; pass < 80 && leftover().length; pass += 1) await recoverer.recoverOrphans();
    assert.deepEqual(leftover(), [], 'every orphan, stale-lifetime and garbage journal is gone');
    assert.equal(seen.length, PRODUCERS, 'each stopped producer\'s row was delivered exactly once before its journal went');
    assert.deepEqual(fs.readdirSync(world.journals).filter((name) => name.endsWith('.sqlite')).sort(), [...liveNames].sort());
    for (const producer of live) assert.equal(producer.health().pending, 1, 'a live producer\'s journal is untouched');
  } finally {
    for (const producer of live) await producer.close();
    await recoverer.close();
  }
});
