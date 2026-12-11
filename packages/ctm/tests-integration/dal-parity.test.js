'use strict';

// @test-inputs: ../lib/server-api-model-bridge-wiring.js

// Stage 2 (Phase P0) of the CTM main-loop / DB-lock "once-for-all" fix — parity
// tests for lib/dal.js. The contract: "DAL routes a sample op identically to today;
// ... zero behavior diff".
//
// Three layers, cheapest/most-precise first:
//   1. Stub-client pass-through: proves dal.read/dal.write forward `op`/`args`
//      UNCHANGED (same object references) to whatever client .request() they
//      reach, with the flag off — the literal "byte-for-byte pass-through"
//      guarantee from the P0 spec.
//   2. Domain resolution: proves resolveDomain() reads OP_META correctly for
//      both call shapes (a bespoke op name, and the generic runDbMutation
//      wrapper whose domain lives on payload.action, not the wrapper name).
//   3. Real-client end-to-end: an isolated temp DB, a real CtmReadPoolClient
//      and a real CtmDbOwnerWorkerClient — dal.read/dal.write vs calling the
//      client's .request() directly must produce IDENTICAL results.
//
// Uses only isolated temp DBs (fs.mkdtempSync + db.initDb(<temp path>)) — never
// the live/default DB path, never a bare db.initDb() with no path argument.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const dal = require('../lib/dal');
const { createReadPoolClient } = require('../lib/read-pool-client');
const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');
const tempDb = require('../tests/helpers/temp-db');
const domainDbPaths = require('../lib/domain-db-paths');
const ownerAuthStore = require('../lib/owner-auth-store');
const { migrateToV39 } = require('../lib/migrations/v39-microsoft-owner-auth');
const { OP_META } = require('@memda/shared/storage/contract');
const vm = require('node:vm');
const acorn = require('acorn');
const acornWalk = require('acorn-walk');
const MODEL_BRIDGE_WIRING_PATH = path.join(__dirname, '..', 'lib', 'server-api-model-bridge-wiring.js');
const { extractFunctionSource } = require('../tests/helpers/source-slice');
const { createCodingSessionGenerationRuntime } = require('../lib/coding-session-generation-runtime');
const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
const { getDbOwnerDispatchDeclaration } = require('../lib/db-owner-op-registry');
// The launch-generation migration is v52 after the pinned-main reconciliation (main owns v51 for the
// native lead transport schema). These fixtures need the generation SCHEMA only — not a version
// stamp, not a floor seed and not the native transport step — so they call the module's exported
// schema-only ensure directly.
const { ensureCodingSessionLaunchGenerationSchema } = require('../lib/migrations/v52-coding-session-launch-generations');
const { CTM_DOMAIN_OPERATION_META } = require('@memda/shared/storage/ctm-domain-operation-contract');

function freshDb(dataDir) {
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../db')];
  return require('../db');
}

after(() => {
  dal.reset();
});

// --- 1. Stub-client pass-through (flag off) --------------------------------

test('dal.isConsolidated() defaults off (CTM_DAL_CONSOLIDATED unset in this process)', () => {
  // The flag is read once at module load, matching every other env-gated flag in this
  // codebase (e.g. CTM_READ_POOL). This test documents the default; the flag's actual
  // on/off behavior (both must be pure pass-through — see the physical-parity test
  // below) is exercised via a subprocess further down.
  assert.equal(dal.CTM_DAL_CONSOLIDATED, false);
  assert.equal(dal.isConsolidated(), false);
});

test('dal.write forwards op/args unchanged to the injected client (flag off = pure pass-through)', async () => {
  dal.reset();
  const calls = [];
  const stubClient = {
    async request(op, payload, opts) {
      calls.push({ op, payload, opts });
      return { ok: true, echoedOp: op };
    },
  };
  dal.configure({ dbOwnerClient: stubClient });
  const args = { action: 'setSetting', args: ['k', 'v'] };
  const opts = { bestEffort: true };
  const result = await dal.write('runDbMutation', args, opts);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, 'runDbMutation');
  // Same object reference — the DAL does not clone/rewrite the payload.
  assert.equal(calls[0].payload, args);
  // opts is a NEW object (domain/dalMode stamped on) but every caller-supplied field
  // survives unchanged, and the original opts object itself is untouched.
  assert.notEqual(calls[0].opts, opts);
  assert.equal(calls[0].opts.bestEffort, true);
  assert.equal(opts.domain, undefined, 'caller-supplied opts object must not be mutated');
  assert.equal(calls[0].opts.domain, 'firehose', 'setSetting stays on the base-resident settings database');
  assert.equal(calls[0].opts.dalMode, 'passthrough');
  assert.deepEqual(result, { ok: true, echoedOp: 'runDbMutation' });
});

test('dal.read forwards op/args unchanged to the injected client (flag off = pure pass-through)', async () => {
  dal.reset();
  const calls = [];
  const stubClient = {
    async request(op, payload, opts) {
      calls.push({ op, payload, opts });
      return { rows: [1, 2, 3] };
    },
  };
  dal.configure({ readPoolClient: stubClient });
  const payload = { dbPath: '/tmp/does-not-matter.db' };
  const result = await dal.read('readControlSnapshot', payload, {});

  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, 'readControlSnapshot');
  assert.equal(calls[0].payload, payload);
  // This read is intentionally untagged, so it resolves to the explicit
  // "unclassified" fallback instead of guessing a domain.
  assert.equal(calls[0].opts.domain, 'unclassified');
  assert.deepEqual(result, { rows: [1, 2, 3] });
});

test('dal.tx(op, args, opts) is dal.write with atomic:true stamped, nothing else changed', async () => {
  dal.reset();
  const calls = [];
  const stubClient = { async request(op, payload, opts) { calls.push({ op, payload, opts }); return 'ok'; } };
  dal.configure({ dbOwnerClient: stubClient });
  /* timing-keep: expected-value literal; the stub client arms no timer, and the assertion mirrors the caller's argument */
  await dal.tx('persistModelSelections', { generation: 1, intents: [] }, { timeoutMs: 5000 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, 'persistModelSelections');
  assert.equal(calls[0].opts.atomic, true);
  assert.equal(calls[0].opts.timeoutMs, 5000);
});

test('dal.tx rejects an array (multi-op batch) instead of silently running non-atomically', async () => {
  dal.reset();
  await assert.rejects(
    dal.tx([{ op: 'setSetting', args: ['a', 1] }, { op: 'setSetting', args: ['b', 2] }]),
    /CTM_DAL_TX_BATCH_NOT_IMPLEMENTED|not implemented in P0/,
  );
});

// --- 2. Domain resolution ----------------------------------------------------

test('resolveDomain reads OP_META directly for a bespoke write-op name', () => {
  assert.equal(dal.resolveDomain('setSetting', ['k', 'v']), 'firehose');
  // addSessionDiagnostic is a telemetry write op (was trackPromptUsage, now core
  // after its FK-to-prompts reclassification — see the prompt_usage FK fix).
  assert.equal(dal.resolveDomain('addSessionDiagnostic', ['s', 'e']), 'telemetry');
});

test('owner auth worker operations carry exact core read/write metadata and are not base-resident', () => {
  assert.deepEqual(OP_META.runOwnerAuthMutation, {
    kind: 'write', equality: 'exact', domain: 'core',
  });
  assert.deepEqual(OP_META.readOwnerAuthStore, {
    kind: 'read', equality: 'exact', domain: 'core',
  });
  assert.equal(dal.resolveDomain('runOwnerAuthMutation', {
    action: 'reconcileOwnerConfig', args: [],
  }), 'core');
  assert.equal(dal.resolveDomain('readOwnerAuthStore', {
    method: 'getOwnerBinding', args: [],
  }), 'core');
  assert.equal(dal.isBaseResidentOp('runOwnerAuthMutation', {}), false);
  assert.equal(dal.isBaseResidentOp('readOwnerAuthStore', {}), false);
});

test('resolveDomain looks through the runDbMutation wrapper to payload.action', () => {
  assert.equal(
    dal.resolveDomain('runDbMutation', { action: 'setSetting', args: ['k', 'v'] }),
    'firehose',
  );
  assert.equal(
    dal.resolveDomain('runDbMutation', { action: 'addSessionDiagnostic', args: [] }),
    'telemetry',
  );
});

test('resolveDomain returns null (not a guess) for an unknown/untagged op', () => {
  assert.equal(dal.resolveDomain('thisOpDoesNotExist', {}), null);
  assert.equal(dal.resolveDomain('runDbMutation', { action: 'thisActionDoesNotExist' }), null);
});

// --- 3. Real-client end-to-end parity ---------------------------------------

test('dal.read produces an identical result to calling the real read-pool client directly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dal-parity-read-'));
  const dbPath = path.join(tmpDir, 'control-snapshot.db');
  const raw = new Database(dbPath);
  raw.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE permission_rules (id INTEGER PRIMARY KEY, tool_name TEXT, pattern TEXT, action TEXT, project_path TEXT);
  `);
  raw.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('ui_pinned_sessions', JSON.stringify(['s-1']));
  raw.close();

  const pool = createReadPoolClient({ size: 2 });
  dal.reset();
  try {
    await pool.start();
    const payload = { dbPath };

    // A) explicit injection path.
    dal.configure({ readPoolClient: pool });
    const viaInjectedDal = await dal.read('readControlSnapshot', payload, {});

    // B) the "active client" fallback path — no injection at all. pool.start() already
    // registered itself as the active read pool (lib/read-pool-client.js), so an
    // unconfigured dal.js must reach the SAME real client.
    dal.reset();
    const viaActiveDal = await dal.read('readControlSnapshot', payload, {});

    // C) calling the existing client directly — the ground truth.
    const direct = await pool.request('readControlSnapshot', payload, {});

    assert.deepEqual(viaInjectedDal, direct);
    assert.deepEqual(viaActiveDal, direct);
    assert.deepEqual(direct.settings.ui_pinned_sessions, ['s-1']);
  } finally {
    dal.reset();
    await pool.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('dal.write produces an identical result and durable side-effect to calling the real db-owner-worker client directly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dal-parity-write-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  const previousSplitFlag = process.env.CTM_DB_DOMAIN_SPLIT;
  let db = null;
  let worker = null;
  let coreWorker = null;
  let originalIsDomainFlipped = null;
  dal.reset();
  try {
    process.env.CTM_DB_DOMAIN_SPLIT = '1';
    db = freshDb(tmpDir);
    tempDb.cloneDb(tmpDir, { name: "task-manager.db", dbModule: db });
    const basePath = db.getDbPath();
    const initialBase = new Database(basePath);
    initialBase.prepare('DELETE FROM settings WHERE key = ?').run('domain_routing_flip:core');
    initialBase.close();
    worker = createDbOwnerWorkerClient({ dbPath: basePath, requestTimeoutMs: 0 });

    // A) explicit injection path.
    dal.configure({ dbOwnerClient: worker });
    const viaInjectedDal = await dal.write('runDbMutation', {
      action: 'setSetting', args: ['dal-parity-key-injected', { via: 'injected' }],
    }, {});

    // B) the "active client" fallback path — no injection. worker.start() (called
    // lazily inside .request()) registers itself in db-owner-worker-client.js's
    // existing activeClientsByDbPath registry, so an unconfigured dal.js reaches it.
    dal.reset();
    const viaActiveDal = await dal.write('runDbMutation', {
      action: 'setSetting', args: ['dal-parity-key-active', { via: 'active' }],
    }, {});

    // C) calling the existing client directly — the ground truth op+result shape.
    const direct = await worker.request('runDbMutation', {
      action: 'setSetting', args: ['dal-parity-key-direct', { via: 'direct' }],
    }, {});

    // All three dispatch shapes return the same (undefined/void) result shape for
    // setSetting, and — more importantly — all three durably wrote their row via the
    // exact same worker/db file (physical parity, not just call-shape parity).
    assert.deepEqual(viaInjectedDal, direct);
    assert.deepEqual(viaActiveDal, direct);

    const raw = new Database(db.getDbPath(), { readonly: true });
    try {
      const rows = raw.prepare('SELECT key, value FROM settings WHERE key LIKE ? ORDER BY key').all('dal-parity-key-%');
      assert.deepEqual(rows.map((r) => r.key), [
        'dal-parity-key-active', 'dal-parity-key-direct', 'dal-parity-key-injected',
      ]);
      assert.deepEqual(JSON.parse(rows.find((r) => r.key === 'dal-parity-key-direct').value), { via: 'direct' });
    } finally {
      raw.close();
    }

    const baseDb = db.getDb();
    migrateToV39({
      getDb: () => baseDb,
      setSchemaVersion: (version) => baseDb.prepare(
        "INSERT INTO settings (key, value, updated_at) VALUES ('schema_version', ?, datetime('now')) "
        + 'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      ).run(String(version)),
      log: { log() {} },
    });
    const corePath = domainDbPaths.resolveDomainDbPath('core', basePath, {
      splitEnabled: true, flipped: true,
    });
    const coreDb = new Database(corePath);
    migrateToV39({ getDb: () => coreDb, setSchemaVersion() {}, log: { log() {} } });
    ownerAuthStore.reconcileOwnerConfig(coreDb, {
      fingerprint: 'core-seed', issuer: 'https://login.microsoftonline.com/tenant-a/v2.0',
      tenantId: 'tenant-a', clientId: 'client-a', instanceId: 'instance-a',
      origin: 'https://ctm.example.com', sessionAbsoluteMs: 300000,
      sessionIdleMs: 120000, now: 2000000,
    });
    coreDb.close();

    dal.reset();
    // Control the DAL's flip observation explicitly: the cloned template can
    // retain a sticky flip in db.js even after its fixture marker is cleared.
    originalIsDomainFlipped = db.isDomainFlipped;
    let flipped = false;
    db.isDomainFlipped = () => flipped;
    dal.configure({ dbPath: basePath });
    const ownerConfig = (fingerprint) => ({
      fingerprint, issuer: 'https://login.microsoftonline.com/tenant-a/v2.0',
      tenantId: 'tenant-a', clientId: 'client-a', instanceId: 'instance-a',
      origin: 'https://ctm.example.com', sessionAbsoluteMs: 300000,
      sessionIdleMs: 120000, now: 2000001,
    });
    const preFlip = await dal.write('runOwnerAuthMutation', {
      action: 'reconcileOwnerConfig', args: [ownerConfig('dal-preflip')],
    });
    assert.equal(preFlip.binding.configFingerprint, 'dal-preflip');
    const preFlipWriter = await dal.resolveDbOwnerWriterClient('core', basePath);
    assert.equal(preFlipWriter, worker, 'pre-flip owner-auth writes use the base worker queue');

    baseDb.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime(\'now\')) '
      + 'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
      .run('domain_routing_flip:core', JSON.stringify('flipped'));
    flipped = true;
    coreWorker = await dal.resolveDbOwnerWriterClient('core', basePath);
    assert.ok(coreWorker, 'post-flip core writer is available');
    assert.notEqual(coreWorker, worker, 'post-flip owner-auth writes use a distinct core worker queue');
    assert.equal(coreWorker.dbPath, corePath);
    assert.equal(coreWorker.baseDbPath, basePath);
    let coreRequests = 0;
    const requestCore = coreWorker.request.bind(coreWorker);
    coreWorker.request = (...args) => {
      coreRequests++;
      return requestCore(...args);
    };

    const postFlip = await dal.write('runOwnerAuthMutation', {
      action: 'reconcileOwnerConfig', args: [ownerConfig('dal-postflip')],
    });
    assert.equal(postFlip.binding.configFingerprint, 'dal-postflip');
    assert.equal(coreRequests, 1, 'DAL dispatches the post-flip mutation to the core queue');

    const readBinding = (filePath) => {
      const handle = new Database(filePath, { readonly: true, fileMustExist: true });
      try { return ownerAuthStore.getOwnerBinding(handle); } finally { handle.close(); }
    };
    assert.equal(readBinding(basePath).configFingerprint, 'dal-preflip');
    assert.equal(readBinding(corePath).configFingerprint, 'dal-postflip');
  } finally {
    dal.reset();
    if (db && originalIsDomainFlipped) db.isDomainFlipped = originalIsDomainFlipped;
    try { if (coreWorker) await coreWorker.close(); } catch {}
    try { if (worker) await worker.close(); } catch {}
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    if (previousSplitFlag === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = previousSplitFlag;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// --- 4. Production runtime wiring: the real server.js constructor seam ----------------
//
// Both
// production model runtimes were constructed with `dbPath` only, so their default owner
// transport was `requestOnActiveDbOwner(dbModule.getDbPath(), op, payload)` — the BASE-path
// active-client lookup, with no DAL/domain resolution. After the core flip that dispatch
// reached the BASE worker, which then opened a SECOND core.db handle of its own instead of
// using the dedicated core writer queue. `_runCtmDbWorkerOp` is the dispatcher that resolves
// the op's domain and routes it to that domain's own writer, and it needs BOTH halves: the
// server.js injection AND an OP_META entry for the op name — resolveDomain() returns null for
// an untagged op, so the injection ALONE still falls through to the base worker.
//
// The tests below execute the REAL server.js constructor initializers, extracted as AST ranges
// (acorn) rather than re-typed, together with the REAL factories, the REAL `_runCtmDbWorkerOp`
// (extracted through the shared source-slice helper), the real DAL/OP_META and real base/core
// owner-worker clients over an isolated cloned topology. A test that supplied its own callback
// could not notice the server keeping the raw default; removing EITHER the injection or the
// operation's core metadata puts the operation back on the base client, which is what these
// assertions reject.

const SERVER_SOURCE_PATH = path.join(__dirname, '..', 'server.js');
const ROOT_DOMAIN_CONTRACT_PATH = path.join(__dirname, '..', '..', 'shared', 'storage', 'ctm-domain-operation-contract.js');
// The legacy timestamp-scale owner the surviving host (257) must adopt over — the live defect's
// own numbers.
const LEGACY_GENERATION = 1791984112324;
const HOST_GENERATION = 257;

// The four owner operations this slice routes, with the exact owner-local declaration each one
// must carry: kind/equality/domain plus the tables the op reads or writes.
const RUNTIME_ROUTING_META = Object.freeze({
  reserveCodingSessionGeneration: {
    kind: 'sqlite-only', equality: 'exact', domain: 'core',
    tables: ['coding_session_launch_generations', 'coding_session_model_state', 'session_lead_route', 'session_lead_token', 'session_lead_token_staging', 'session_subagent_pick_launch', 'coding_model_transitions'],
  },
  adoptCodingSessionModelOwner: {
    kind: 'sqlite-only', equality: 'exact', domain: 'core',
    tables: ['coding_session_launch_generations', 'coding_session_model_state', 'session_lead_route', 'session_lead_token', 'session_lead_token_staging', 'session_subagent_pick_launch', 'coding_model_transitions', 'agent_sessions', 'startup_tasks'],
  },
  bindCodingSessionModelState: {
    kind: 'sqlite-only', equality: 'exact', domain: 'core',
    tables: ['coding_session_model_state', 'coding_session_launch_generations', 'agent_sessions', 'startup_tasks'],
  },
  persistCodingSessionModelObservation: {
    kind: 'sqlite-only', equality: 'exact', domain: 'core',
    tables: ['coding_session_model_state', 'agent_sessions', 'startup_tasks'],
  },
});

// The approved
// session-model-intent read is a CORE-domain owner operation. Its declaration is exact — a plain
// read with no table guessing — and must appear identically in the root contract and OP_META,
// exactly like the four owner operations above.
const INTENT_READ_META = Object.freeze({
  getSessionModelIntent: {
    kind: 'read', equality: 'exact', domain: 'core', tables: ['session_model_intent'],
  },
});

// Stage-A fixture DDL for the intent table. The production CREATE lives in the eventually
// lead-approved numbered migration + boot ensure; a test may not import a guessed migration
// number, and this literal is only the routing fixture's own schema.
const INTENT_TABLE_DDL = `CREATE TABLE IF NOT EXISTS session_model_intent (
  ctm_session_id TEXT PRIMARY KEY REFERENCES ctm_sessions(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision>=1),
  intent_json TEXT NOT NULL CHECK(json_valid(intent_json))
) STRICT`;
const INTENT_READ_SESSION = 'wp2a-routing-intent-session';

// The routed fixture uses canonical alias values as its per-file markers so the topology case never
// depends on dubious semantic data. This does NOT add a catalog-membership requirement anywhere: an
// immutable approved alias may outlive the current vocabulary (that stability is proved in
// session-surface-preference.test.js, not here).
function intentRowJson(selection) {
  return JSON.stringify({
    revision: 1, selection, selectionKind: 'alias', routeId: null, effort: null, authority: 'ctm-action',
    evidenceId: `transition:wp2a-routing-transition:${'a'.repeat(64)}`,
    userActionId: '5e558b50-5e55-4823-8a34-e6a9cd040258', changedAtMs: 1760000000000,
  });
}

// The SAME session id gets a DIFFERENTIABLE row in each file, so a wrong-file read is visible.
function seedIntentTable(raw, selection) {
  // Deliberate TOPOLOGY fixture scaffolding ONLY — this is not migration, copy/flip or approval
  // proof. The manufactured base/core files are not produced by the real ladder, and the bundled
  // better-sqlite3 build compiles `SQLITE_DEFAULT_FOREIGN_KEYS=1` (deps/defines.gypi), so EVERY raw
  // handle here enforces the intent table's cascading FK — a cross-FILE foreign key is not a thing in
  // SQLite, so each manufactured file needs its own real parent row. Create the minimal parent first
  // (a no-op against a real full-template schema) and seed the child only after it exists.
  // FK enforcement is never disabled, and the child's exact STRICT FK/cascade is untouched.
  raw.exec('CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY, provider TEXT, title TEXT)');
  assert.equal(raw.pragma('foreign_keys', { simple: true }), 1,
    'the manufactured fixture handle must enforce foreign keys, like every production handle');
  raw.exec(INTENT_TABLE_DDL);
  raw.prepare('INSERT OR IGNORE INTO ctm_sessions (id, provider, title) VALUES (?, ?, ?)')
    .run(INTENT_READ_SESSION, 'claude', 'intent routing');
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM ctm_sessions WHERE id=?').get(INTENT_READ_SESSION).n, 1,
    'the child intent row gets a REAL parent row in the SAME file');
  raw.prepare('INSERT OR REPLACE INTO session_model_intent (ctm_session_id, revision, intent_json) VALUES (?,?,?)')
    .run(INTENT_READ_SESSION, 1, intentRowJson(selection));
}

let _serverSourceCache = null;
function serverSource() {
  if (_serverSourceCache === null) _serverSourceCache = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  return _serverSourceCache;
}

let _serverAstCache = null;
function serverAst() {
  if (_serverAstCache === null) _serverAstCache = acorn.parse(serverSource(), { ecmaVersion: 'latest', sourceType: 'script' });
  return _serverAstCache;
}

// The ACTUAL factory initializer from its owner: leadModelSwitch is assigned through S in the
// ordinary model/bridge helper; the other runtimes remain declarations in logical server text.
function runtimeInitializerSource(name) {
  const fromBridge = name === 'leadModelSwitch';
  const source = fromBridge ? fs.readFileSync(MODEL_BRIDGE_WIRING_PATH, 'utf8') : serverSource();
  const ast = fromBridge ? acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script' }) : serverAst();
  let producer = null;
  acornWalk.simple(ast, {
    VariableDeclarator(node) {
      if (!fromBridge && !producer && node.id && node.id.type === 'Identifier' && node.id.name === name) producer = node;
    },
    AssignmentExpression(node) {
      const left = node.left;
      if (fromBridge && !producer && node.operator === '=' && left.type === 'MemberExpression' && !left.computed
        && left.object.type === 'Identifier' && left.object.name === 'S' && left.property.name === name) producer = node;
    },
  });
  assert.ok(producer, fromBridge ? `server model/bridge wiring must assign S.${name}` : `server.js must declare ${name}`);
  const initializer = fromBridge ? producer.right : producer.init;
  assert.equal(initializer && initializer.type, 'CallExpression', `${name} must be initialized by its factory call`);
  return source.slice(initializer.start, initializer.end);
}

/*
 * Compose the real runtimes from the real server initializers in an inert VM scope. Only
 * unrelated boot/pressure/diagnostic/broadcast services are stubbed; `createCodingSession*Runtime`
 * are the real modules, `_dal` is the real DAL (so OP_META/domain resolution is the production
 * one), and `_runCtmDbWorkerOp` is the real dispatcher function sliced out of server.js.
 */
function composeServerRuntimes({ dbModule, dalModule, sessions, baseClient, onDiagnostic }) {
  const context = {
    console,
    createCodingSessionGenerationRuntime,
    createCodingSessionModelRuntime,
    sessions,
    sessionCreateProvider: null,
    dbModule,
    _dal: dalModule,
    _domainSplitEnabled: domainDbPaths.isDomainSplitEnabled,
    getDbOwnerDispatchDeclaration,
    canRunDbOwnerProducer: () => true,
    _loadPressure: { getStatus: () => ({ allowBatchSlice: false }), consumeBatchToken: () => {} },
    _dbMaintenanceInProgress: false,
    _scheduleCtmDbMaintenanceWorkerIdleClose: () => {},
    _getCtmDbWorkerClient: () => baseClient,
    _getCtmDbMaintenanceWorkerClient: () => null,
    recordSessionDiagnostic: (sessionId, key, detail) => { onDiagnostic(sessionId, key, detail); },
    broadcastSessionList: () => {},
    leadModelObserver: { observeSelection: () => {} },
    _getLiveModelSession: (id) => sessions.get(id),
    _launchPlanCoordinator: null,
    // The DeepSeek Harness runtime/session module the initializer passes to its dsh
    // controller; inert here (no dsh session exists in these tests).
    dshRuntime: null,
    dshSession: null,
    // Every identifier the REAL `leadModelSwitch` initializer reads. Only unrelated services
    // are inert; the dispatcher, the two clients and both runtimes are the production ones.
    require: (id) => {
      if (id === './lib/lead-model-switch-runtime') return require('../lib/lead-model-switch-runtime');
      if (id === './lib/harness-model-profile') return require('../lib/harness-model-profile');
      if (id === './lib/data-dir') return require('../lib/data-dir');
      // The model runtime's launch-record reconciler (real module).
      if (id === './lib/lead-launch-record-reconcile') return require('../lib/lead-launch-record-reconcile');
      throw new Error(`unexpected require from the server lead-model initializer: ${id}`);
    },
    getSession: (id) => sessions.get(id),
    detectAgentType: (cmd) => (String(cmd).includes('codex') ? 'codex' : (String(cmd).includes('claude') ? 'claude' : null)),
    _lifecycleResumeTarget: (session) => session?._claudeSessionId || session?._providerResumeId || '',
    extractResumeTarget: () => null,
    parkSession: async () => ({ ok: true }),
    // Shard S12: parkSession moved VERBATIM to lib/session-park.js, so the real `leadModelSwitch`
    // initializer sliced below now reads the server.js module binding `sessionPark.parkSession`
    // instead of the bare `parkSession` shorthand. The inert scope exposes the same stub under
    // the module object; the production wiring under test is unchanged.
    sessionPark: { parkSession: async () => ({ ok: true }) },
    _startDeferredRestoreSession: async () => true,
    _standupLiveStatusForSession: () => 'idle',
    _isServerWaitingForInput: () => false,
    _restartGuardBlocksWaitingForInput: () => false,
    _standupWaitingReason: () => '',
    _providerActivelyGenerating: () => false,
    _getHeadlessViewportRead: async () => ({ ok: true, text: '' }),
    stripAnsi: (value) => String(value),
    broadcastToAll: () => {},
    statusHooks: { _bus: { on: () => {} } },
    requestMemdaData: async () => ({ models: [], next_page_token: '' }),
    _prepareLeadTransitionTargetPlan: async () => ({ ok: false, reason: 'not_used' }),
    _prepareLifecycleTranscript: async () => ({ transcript: null, codexRolloutPath: '' }),
    SESSION_TRANSCRIPT_TRASH_ROOT: '/tmp/ctm-dal-parity-trash',
    _runReadPoolOp: async () => ({}),
    serverConfig: { HOME: '/tmp', CTM_CODEX_MCP_TRANSPORT_GUARD: '0' },
    codexPaths: require('../lib/codex-paths'),
    oauthProxySupervisor: { DEFAULT_PORT: 3459 },
  };
  vm.createContext(context);
  vm.runInContext(extractFunctionSource(serverSource(), '_runCtmDbWorkerOp', { kind: 'function' }).text, context,
    { filename: 'server.js#_runCtmDbWorkerOp' });
  vm.runInContext(`globalThis.__generationRuntime = (${runtimeInitializerSource('_codingSessionGenerationRuntime')});`
    + `\nglobalThis.__modelRuntime = (${runtimeInitializerSource('_codingSessionModelRuntime')});`, context,
  { filename: 'server.js#runtime-initializers' });
  // The REAL lead-model runtime initializer, evaluated with the SAME canonical model runtime and the
  // SAME domain dispatcher the server injects -- never a hand-copied requestOwner callback.
  context._codingSessionModelRuntime = context.__modelRuntime;
  context._dal = dalModule;
  // Namespace bindings expose the SAME collaborators to the helper's actual initializer. S stays
  // live, including the coordinator assigned below; existing server-runtime require closures keep
  // their original owner while the helper resolves its own rebased requires.
  context.sessionPark._prepareLifecycleTranscript = context._prepareLifecycleTranscript;
  const leadContext = {
    S: context, recordLifecycle: context, startDeferred: context, markServer: context,
    completeRestore: context, waitState: context, getHeadless: context, terminalTail: context,
    wsOutbound: context, getMemda: context, runCtm: context,
    require: (id) => {
      if (id === './lead-model-switch-runtime') return require('../lib/lead-model-switch-runtime');
      if (id === './harness-model-profile') return require('../lib/harness-model-profile');
      if (id === './data-dir') return require('../lib/data-dir');
      throw new Error(`unexpected require from the server model/bridge lead-model initializer: ${id}`);
    },
  };
  vm.runInNewContext(`globalThis.__leadModelSwitch = (${runtimeInitializerSource('leadModelSwitch')});`, leadContext,
    { filename: 'lib/server-api-model-bridge-wiring.js#lead-model-switch-initializer' });
  // The coordinator is an unrelated service at this granularity, but it must keep the real
  // coordinator's contract: it allocates through the runtime's own allocator and returns the
  // allocated GENERATION NUMBER (lib/launch-plan-pool.js `reserveGeneration`), never the
  // allocator's `{generation}` envelope.
  context._launchPlanCoordinator = {
    reserveGeneration: async (sessionId, minimumGeneration) => (
      await context.__generationRuntime.allocateGeneration({ sessionId, minimumGeneration })
    ).generation,
  };
  return {
    generationRuntime: context.__generationRuntime,
    modelRuntime: context.__modelRuntime,
    dispatcher: context._runCtmDbWorkerOp,
    leadModelSwitch: leadContext.__leadModelSwitch,
  };
}

function watchClientRequests(client) {
  const ops = [];
  const request = client.request.bind(client);
  client.request = (op, payload, options) => { ops.push(op); return request(op, payload, options); };
  return ops;
}

function withRawDb(filePath, fn) {
  const handle = new Database(filePath);
  try { fn(handle); } finally { handle.close(); }
}

// Rows for one id, or [] when the table itself is absent from that file ("this file holds no such
// row" is the true statement either way, and it keeps a missing table a clear array mismatch
// instead of a null dereference).
function rowsFor(raw, table, column, value) {
  if (!raw.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(table)) return [];
  return raw.prepare(`SELECT * FROM ${table} WHERE ${column} = ?`).all(value);
}

/*
 * One isolated flipped topology: a cloned task-manager.db + its core.db sibling, the per-file
 * fixture DDL, and REAL base/core owner-worker clients. Every fixture write happens HERE, before
 * any client starts. The sibling topology is manufactured by the fixture — this proves nothing
 * about the production copy/flip migration, which is why the metadata test above is the only
 * claim about the declarations themselves.
 */
async function withRuntimeRoutingTopology(label, options, run) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-runtime-routing-${label}-`));
  const previousDataDir = process.env.CTM_DATA_DIR;
  const previousSplitFlag = process.env.CTM_DB_DOMAIN_SPLIT;
  let dbModule = null; let dalModule = null; let baseClient = null; let coreClient = null;
  let originalIsDomainFlipped = null;
  try {
    process.env.CTM_DB_DOMAIN_SPLIT = '1';
    process.env.CTM_DATA_DIR = tmpDir;
    // A fresh db.js/model pair, and a dal.js whose own `_db()` resolves to THAT same instance —
    // the flip patch below has to be visible to the router the dispatcher calls.
    delete require.cache[require.resolve('../db')];
    dbModule = require('../db');
    delete require.cache[require.resolve('../lib/dal')];
    dalModule = require('../lib/dal');
    dalModule.reset();
    tempDb.cloneDb(tmpDir, { name: 'task-manager.db', dbModule });
    const basePath = dbModule.getDbPath();
    const corePath = domainDbPaths.resolveDomainDbPath('core', basePath, { splitEnabled: true, flipped: true });
    assert.notEqual(path.resolve(basePath), path.resolve(corePath), 'the fixture must be a real base/core sibling topology');

    withRawDb(basePath, (raw) => {
      raw.prepare('DELETE FROM settings WHERE key = ?').run('domain_routing_flip:core');
      if (options.flipCore) {
        raw.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now')) "
          + 'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
          .run('domain_routing_flip:core', JSON.stringify('flipped'));
      }
      // The launch-generation DDL is seeded explicitly on the file THIS case treats as
      // authoritative, so the case does not depend on which file the template happened to put it in.
      ensureCodingSessionLaunchGenerationSchema({ getDb: () => raw });
      // An OPTIONAL base-file seed hook, so a routing case can give the base file its own
      // distinguishable intent row (wrong-file reads then show up as a value mismatch, not just a
      // missing table). Still written here, before any owner client starts.
      if (options.seedBase) options.seedBase(raw, dbModule);
    });
    withRawDb(corePath, (raw) => {
      ensureCodingSessionLaunchGenerationSchema({ getDb: () => raw });
      options.seed(raw, dbModule);
    });

    baseClient = createDbOwnerWorkerClient({ dbPath: basePath, requestTimeoutMs: 0 });
    coreClient = createDbOwnerWorkerClient({ dbPath: corePath, baseDbPath: basePath, requestTimeoutMs: 0 });
    await Promise.all([baseClient.start(), coreClient.start()]);
    assert.equal(baseClient.dbPath, basePath, 'the base client drives the base file');
    assert.equal(coreClient.dbPath, corePath, 'the core client drives the core domain sibling');
    assert.equal(coreClient.baseDbPath, basePath, 'the core client knows its true base anchor');
    const baseOps = watchClientRequests(baseClient);
    const coreOps = watchClientRequests(coreClient);

    originalIsDomainFlipped = dbModule.isDomainFlipped;
    dbModule.isDomainFlipped = () => options.flipCore === true;

    const sessions = new Map();
    const diagnostics = [];
    const runtimes = composeServerRuntimes({
      dbModule, dalModule, sessions, baseClient, onDiagnostic: (...args) => diagnostics.push(args),
    });
    await run({ ...runtimes, sessions, diagnostics, baseOps, coreOps, basePath, corePath, dbModule });
  } finally {
    if (dalModule) dalModule.reset();
    if (dbModule && originalIsDomainFlipped) dbModule.isDomainFlipped = originalIsDomainFlipped;
    try { if (coreClient) await coreClient.close(); } catch { /* best-effort teardown */ }
    try { if (baseClient) await baseClient.close(); } catch { /* best-effort teardown */ }
    try { if (dbModule) dbModule.closeDb({ checkpointMode: 'NONE' }); } catch { /* best-effort teardown */ }
    delete require.cache[require.resolve('../db')];
    delete require.cache[require.resolve('../lib/dal')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    if (previousSplitFlag === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = previousSplitFlag;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('the four owner operations declare core owner-local metadata in the root contract and OP_META', () => {
  assert.equal(fs.existsSync(ROOT_DOMAIN_CONTRACT_PATH), true, 'the canonical packages/shared/ contract file must exist');
  for (const [op, meta] of Object.entries(RUNTIME_ROUTING_META)) {
    assert.deepEqual(CTM_DOMAIN_OPERATION_META[op], meta, `root CTM_DOMAIN_OPERATION_META.${op}`);
    assert.deepEqual(OP_META[op], meta, `OP_META.${op} must carry the same declaration`);
    assert.equal(dal.resolveDomain(op, {}), 'core', `${op} must resolve to the core domain`);
    assert.equal(dal.isBaseResidentOp(op, {}), false, `${op} is not a base-resident op`);
  }
  assert.equal(dal.resolveDomain('thisOpWasNeverTagged', {}), null, 'an untagged op still resolves to null rather than guessing');
});

test('the intent read declares exact core owner metadata and the existing transition writes declare the table they read', () => {
  assert.equal(fs.existsSync(ROOT_DOMAIN_CONTRACT_PATH), true, 'the canonical packages/shared/ contract file must exist');
  const meta = INTENT_READ_META.getSessionModelIntent;
  assert.deepEqual(CTM_DOMAIN_OPERATION_META.getSessionModelIntent, meta, 'root CTM_DOMAIN_OPERATION_META.getSessionModelIntent');
  assert.deepEqual(OP_META.getSessionModelIntent, meta, 'OP_META.getSessionModelIntent must carry the same declaration');
  assert.equal(dal.resolveDomain('getSessionModelIntent', {}), 'core', 'the intent read must resolve to the core domain');
  assert.equal(dal.isBaseResidentOp('getSessionModelIntent', {}), false, 'the intent read is not base-resident');
  // The owner registry declares the exact dispatch contract (one bounded read, never resumable).
  const declaration = getDbOwnerDispatchDeclaration('getSessionModelIntent', {});
  assert.equal(declaration.expectedMs, 100);
  assert.equal(declaration.resumable, false);
  // The EXISTING transition writes must declare the table they now read; every previously declared
  // route/token/startup/outbox table is preserved.
  for (const op of ['beginCodingModelTransition', 'commitCodingModelTransition']) {
    assert.ok(Array.isArray(CTM_DOMAIN_OPERATION_META[op].tables), `${op} declares its tables`);
    assert.ok(CTM_DOMAIN_OPERATION_META[op].tables.includes('session_model_intent'), `${op} must declare session_model_intent`);
  }
  for (const table of ['coding_model_transitions', 'session_lead_route', 'session_lead_effort', 'session_lead_token', 'session_lead_token_staging', 'startup_tasks', 'sync_outbox', 'agent_sessions']) {
    assert.ok(CTM_DOMAIN_OPERATION_META.commitCodingModelTransition.tables.includes(table), `commitCodingModelTransition keeps declaring ${table}`);
  }
});

test('pre-flip: the production initializers resolve the authoritative base client and the reserved generation lands in the base file', async () => {
  const GENERATION_ID = 'routing-preflip-generation';
  await withRuntimeRoutingTopology('pre-flip', {
    flipCore: false,
    seed: () => {},
  }, async ({ generationRuntime, dispatcher, sessions, baseOps, coreOps, basePath, corePath }) => {
    assert.equal(typeof dispatcher, 'function', 'the real server dispatcher is what the runtimes call');
    sessions.set(GENERATION_ID, { id: GENERATION_ID });

    const reserved = await generationRuntime.reserveSessionGeneration(GENERATION_ID);
    assert.equal(reserved.ok, true, `the durable reservation must succeed pre-flip (${reserved.code || ''} ${reserved.message || ''})`);
    assert.ok(Number.isSafeInteger(reserved.generation) && reserved.generation > 0, 'a real generation was allocated');
    assert.equal(generationRuntime.revalidateReservation(reserved).ok, true, 'the launch-site revalidation accepts the real reservation');

    assert.deepEqual(baseOps, ['reserveCodingSessionGeneration'],
      'pre-flip the core domain is still authoritative in the base file, so the base client serves it');
    assert.deepEqual(coreOps, [], 'pre-flip nothing may be dispatched to the dedicated core writer');

    const raw = new Database(basePath, { readonly: true });
    try {
      assert.deepEqual(rowsFor(raw, 'coding_session_launch_generations', 'ctm_session_id', GENERATION_ID), [{
        ctm_session_id: GENERATION_ID,
        generation: reserved.generation,
        retired_through_generation: 0,
        last_reserved_generation: reserved.generation,
      }], 'the reservation is durable in the base file');
    } finally { raw.close(); }

    const sibling = new Database(corePath, { readonly: true });
    try {
      assert.deepEqual(rowsFor(sibling, 'coding_session_launch_generations', 'ctm_session_id', GENERATION_ID), [],
        'pre-flip the reservation must not appear in the core sibling file');
    } finally { sibling.close(); }
  });
});

test('post-flip: the production initializers route reserve/bind/persist/adopt and a normal core title write to the SAME dedicated core client', async () => {
  const GENERATION_ID = 'routing-postflip-generation';
  const MODEL_ID = 'routing-postflip-model';
  const MODEL_THREAD = 'routing-postflip-thread';
  const ADOPT_ID = 'routing-postflip-adopt';
  const ADOPT_THREAD = 'routing-postflip-adopt-thread';
  const TITLE = 'Agent-routed core title';
  const recipe = (ctmSessionId, processGeneration, providerThreadId) => ({
    version: 1, ctmSessionId, processGeneration, harness: 'claude-code', providerThreadId,
    routeId: null, wireModelId: null, profileFingerprint: null, factsRevision: null, transitionId: null,
  });
  await withRuntimeRoutingTopology('post-flip', {
    flipCore: true,
    seed: (raw, dbModuleForSeed) => {
      raw.prepare('INSERT INTO ctm_sessions (id, provider, title) VALUES (?, ?, ?)').run(MODEL_ID, 'claude', MODEL_ID);
      raw.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider) VALUES (?, ?, ?)').run(MODEL_THREAD, MODEL_ID, 'claude');
      raw.prepare('INSERT INTO ctm_sessions (id, provider, title) VALUES (?, ?, ?)').run(ADOPT_ID, 'claude', ADOPT_ID);
      raw.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider) VALUES (?, ?, ?)').run(ADOPT_THREAD, ADOPT_ID, 'claude');
      // Seeded through the production store (not hand-written SQL): the historical timestamp-scale
      // owner an ordinary bind can never repair.
      const legacy = dbModuleForSeed.bindCodingSessionModelState({
        ctmSessionId: ADOPT_ID, agentType: 'claude', providerSessionId: ADOPT_THREAD, processGeneration: LEGACY_GENERATION,
      });
      assert.equal(legacy.changed, true, 'the fixture seeds the legacy timestamp-scale owner');
    },
  }, async ({ generationRuntime, modelRuntime, dispatcher, sessions, baseOps, coreOps, basePath, corePath }) => {
    sessions.set(GENERATION_ID, { id: GENERATION_ID });
    sessions.set(MODEL_ID, {
      id: MODEL_ID, cmd: 'claude', _claudeSessionId: MODEL_THREAD, _modelProcessGeneration: 1, createdAt: 5,
    });
    const adoptSession = {
      id: ADOPT_ID, cmd: 'claude', createdAt: 5,
      ptyProcess: { modelProcessGeneration: HOST_GENERATION, modelExecutionRecipe: recipe(ADOPT_ID, HOST_GENERATION, ADOPT_THREAD) },
      _modelProcessGeneration: HOST_GENERATION, _launchPlanGeneration: HOST_GENERATION,
      _modelExecutionRecipe: recipe(ADOPT_ID, HOST_GENERATION, ADOPT_THREAD),
      _claudeSessionId: ADOPT_THREAD,
    };
    sessions.set(ADOPT_ID, adoptSession);

    // 1. durable launch-generation reservation (server.js's generation runtime).
    const reserved = await generationRuntime.reserveSessionGeneration(GENERATION_ID);
    assert.equal(reserved.ok, true, `the durable reservation must succeed post-flip (${reserved.code || ''} ${reserved.message || ''})`);
    assert.ok(Number.isSafeInteger(reserved.generation) && reserved.generation > 0, 'a real generation was allocated');

    // 2. bind + persist through the runtime's own observe path (no hand-supplied owner).
    const observed = await modelRuntime.observeHook(MODEL_ID, 'claude', 'model', {
      hook_event_name: 'SessionStart', model: 'claude-sonnet-4-5-20250929',
    });
    assert.equal(observed.changed, true, 'the bind+persist observation committed through the owner transport');

    // 3. qualified LOWER-generation host adoption over the seeded legacy owner.
    assert.equal(modelRuntime.registerAdoptedOwner(adoptSession, { adapter: adoptSession.ptyProcess, isCurrentOwner: () => true }), true,
      'the exact session/generation/thread receipt mints the private adoption grant');
    const adopted = await modelRuntime.observeHook(ADOPT_ID, 'claude', 'model', {
      hook_event_name: 'SessionStart', model: 'claude-opus-4-6-20260101',
    });
    assert.equal(adopted.changed, true, 'the lower-generation adoption committed');

    // 4. a normal core-domain title write through the same real dispatcher.
    await dispatcher('runDbMutation', { action: 'setSessionTitleNew', args: [MODEL_ID, TITLE, true] });

    assert.deepEqual(baseOps, [],
      'after the core flip no core-domain operation may reach the base client (that is the second-core.db-handle bypass)');
    for (const op of ['reserveCodingSessionGeneration', 'bindCodingSessionModelState', 'persistCodingSessionModelObservation', 'adoptCodingSessionModelOwner', 'runDbMutation']) {
      assert.ok(coreOps.includes(op), `${op} must reach the dedicated core client`);
    }
    assert.equal(coreOps.filter((op) => op === 'bindCodingSessionModelState').length, 2,
      'bind ran for the ordinary bind and for the adoption CAS');
    assert.equal(coreOps.filter((op) => op === 'persistCodingSessionModelObservation').length, 2,
      'persist ran for the ordinary observation and for the adopted one');

    const core = new Database(corePath, { readonly: true });
    try {
      assert.deepEqual(rowsFor(core, 'coding_session_launch_generations', 'ctm_session_id', GENERATION_ID), [{
        ctm_session_id: GENERATION_ID,
        generation: reserved.generation,
        retired_through_generation: 0,
        last_reserved_generation: reserved.generation,
      }], 'the reserved generation is durable in the core file');
      const modelState = rowsFor(core, 'coding_session_model_state', 'ctm_session_id', MODEL_ID)[0];
      assert.ok(modelState, 'the observed session has a durable model-state row in the core file');
      assert.equal(modelState.agent_type, 'claude');
      assert.equal(modelState.provider_session_id, MODEL_THREAD);
      assert.equal(modelState.process_generation, 1);
      assert.ok(modelState.revision >= 1, 'the observation advanced the durable revision');
      assert.equal(JSON.parse(modelState.resolved_json).value, 'claude-sonnet-4-5-20250929');
      const adoptedState = rowsFor(core, 'coding_session_model_state', 'ctm_session_id', ADOPT_ID)[0];
      assert.ok(adoptedState, 'the adopted session has a durable model-state row in the core file');
      assert.equal(adoptedState.process_generation, HOST_GENERATION, 'the surviving host generation replaced the legacy timestamp owner');
      assert.equal(adoptedState.revision, 2, 'adopt then persist each advanced the revision once');
      assert.equal(core.prepare('SELECT title FROM ctm_sessions WHERE id = ?').get(MODEL_ID).title, TITLE,
        'the core title write is durable in the core file');
    } finally { core.close(); }

    const base = new Database(basePath, { readonly: true });
    try {
      for (const [table, column, id] of [
        ['coding_session_launch_generations', 'ctm_session_id', GENERATION_ID],
        ['coding_session_model_state', 'ctm_session_id', MODEL_ID],
        ['coding_session_model_state', 'ctm_session_id', ADOPT_ID],
      ]) {
        assert.deepEqual(rowsFor(base, table, column, id), [], `${table} must hold no ${id} row in the base file`);
      }
      const baseTitle = rowsFor(base, 'ctm_sessions', 'id', MODEL_ID);
      if (baseTitle.length) assert.notEqual(baseTitle[0].title, TITLE, 'the core title write must not land in the base file');
    } finally { base.close(); }
  });
});

// Read routing: the approved-intent read is a REAL core-domain owner operation.
// These cases drive the ACTUAL dispatcher sliced out of server.js with REAL base/core owner-worker
// clients, and the intent schema/data is written into each file before any client starts, with a
// DISTINGUISHABLE row per file so a wrong-file read shows up as a value mismatch.
//
// ALSO covered here: the production intent-reading runtime factory and its `requestOwner` injection.
// `composeServerRuntimes` evaluates the ACTUAL `leadModelSwitch` initializer expression, so the cases
// below drive the real `options()` through the real `_runCtmDbWorkerOp` with the real model runtime.
test('runtime injection: the REAL lead-model runtime reads the durable intent through the REAL dispatcher, pre and post flip', async () => {
  await withRuntimeRoutingTopology('wp2a-runtime-preflip', {
    flipCore: false,
    seedBase: (raw) => seedIntentTable(raw, 'opus'),
    seed: (raw) => seedIntentTable(raw, 'fable'),
  }, async (ctx) => {
    const session = { id: INTENT_READ_SESSION, type: 'pty', cmd: 'claude', ptyProcess: { pid: 1 },
      _claudeSessionId: 'resume-1', _modelProcessGeneration: 0, _launchEnvOverrides: {} };
    ctx.sessions.set(INTENT_READ_SESSION, session);
    const out = await ctx.leadModelSwitch.options(INTENT_READ_SESSION);
    assert.equal(out.status, 200, JSON.stringify(out));
    assert.deepEqual(out.body.expected_owner, { ctmSessionId: INTENT_READ_SESSION, agentType: 'claude',
      providerSessionId: 'resume-1', processGeneration: 0 }, 'canonical generation 0 survives the real wiring');
    assert.equal(out.body.action_state, 'ready');
    assert.equal(out.body.intent_revision, 1);
    assert.equal(out.body.intent.selection, 'opus', 'pre-flip the authoritative base row is read');
    assert.deepEqual(ctx.baseOps, ['getSessionModelIntent'], 'pre-flip the base client serves the read');
    assert.deepEqual(ctx.coreOps, [], 'pre-flip nothing reaches the dedicated core writer');
  });
  await withRuntimeRoutingTopology('wp2a-runtime-postflip', {
    flipCore: true,
    seedBase: (raw) => seedIntentTable(raw, 'opus'),
    seed: (raw) => seedIntentTable(raw, 'fable'),
  }, async (ctx) => {
    ctx.sessions.set(INTENT_READ_SESSION, { id: INTENT_READ_SESSION, type: 'pty', cmd: 'claude',
      ptyProcess: { pid: 1 }, _claudeSessionId: 'resume-1', _modelProcessGeneration: 0, _launchEnvOverrides: {} });
    const out = await ctx.leadModelSwitch.options(INTENT_READ_SESSION);
    assert.equal(out.status, 200, JSON.stringify(out));
    assert.equal(out.body.intent_revision, 1);
    assert.equal(out.body.intent.selection, 'fable', 'post-flip the dedicated core sibling is authoritative');
    assert.deepEqual(ctx.coreOps, ['getSessionModelIntent'], 'post-flip the read reaches the core client');
    assert.deepEqual(ctx.baseOps, [], 'post-flip nothing reaches the base client for a core-domain read');
  });
});

test('read routing pre-flip: the intent read resolves the authoritative base file and never touches the core sibling', async () => {
  await withRuntimeRoutingTopology('wp2a-intent-preflip', {
    flipCore: false,
    seedBase: (raw) => seedIntentTable(raw, 'opus'),
    seed: (raw) => seedIntentTable(raw, 'fable'),
  }, async ({ dispatcher, baseOps, coreOps }) => {
    const read = await dispatcher('getSessionModelIntent', { ctmSessionId: INTENT_READ_SESSION });
    assert.equal(read.revision, 1, `pre-flip the intent read must be served (${read && read.code ? read.code : ''})`);
    assert.equal(read.intent.selection, 'opus', 'pre-flip the authoritative base row is the one read');
    assert.equal(read.intent.selectionKind, 'alias');
    assert.equal(read.intent.authority, 'ctm-action');
    assert.deepEqual(baseOps, ['getSessionModelIntent'], 'pre-flip the base client serves the core-classified intent read');
    assert.deepEqual(coreOps, [], 'pre-flip nothing may be dispatched to the dedicated core writer');

    const absent = await dispatcher('getSessionModelIntent', { ctmSessionId: 'wp2a-routing-absent-session' });
    assert.deepEqual(absent, { revision: 0, intent: null }, 'a session with no approved intent reads explicit absence');
    assert.deepEqual(baseOps, ['getSessionModelIntent', 'getSessionModelIntent'], 'absence is still served by the base client');
    assert.deepEqual(coreOps, []);
  });
});

test('read routing post-flip: the intent read moves to the dedicated core writer and never falls back to the base file', async () => {
  await withRuntimeRoutingTopology('wp2a-intent-postflip', {
    flipCore: true,
    seedBase: (raw) => seedIntentTable(raw, 'opus'),
    seed: (raw) => seedIntentTable(raw, 'fable'),
  }, async ({ dispatcher, baseOps, coreOps }) => {
    const read = await dispatcher('getSessionModelIntent', { ctmSessionId: INTENT_READ_SESSION });
    assert.equal(read.revision, 1, `post-flip the intent read must be served (${read && read.code ? read.code : ''})`);
    assert.equal(read.intent.selection, 'fable', 'post-flip the dedicated core sibling is authoritative');
    assert.equal(read.intent.selectionKind, 'alias');
    assert.deepEqual(coreOps, ['getSessionModelIntent'], 'post-flip the read reaches the dedicated core client');
    assert.deepEqual(baseOps, [], 'post-flip nothing may reach the base client for a core-domain read');

    const absent = await dispatcher('getSessionModelIntent', { ctmSessionId: 'wp2a-routing-absent-session' });
    assert.deepEqual(absent, { revision: 0, intent: null }, 'a session with no approved intent reads explicit absence');
    assert.deepEqual(coreOps, ['getSessionModelIntent', 'getSessionModelIntent']);
    assert.deepEqual(baseOps, []);
  });
});
