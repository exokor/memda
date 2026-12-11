'use strict';

// Thin per-machine process for tests-integration/multi-machine-roundtrip.test.js's four-process
// multi-hub history qualification.
//
// WHAT THIS IS. ONE real CTM database (a `tests/helpers/temp-db` clone — never a bare `db.initDb()`)
// in its own tmpdir, its own $HOME and its own HTTP origin on an OS-assigned port, with the REAL
// production modules composed the way server/init/13.js composes them:
//
//   lib/population-runtime           createPopulationRuntime + createInterestTransport
//   lib/population-configuration     the ACTUAL assignment facade (owner op + its own load())
//   lib/hub-role                     the ACTUAL role facade      (owner op + its own load())
//   lib/population-data-receiver     createDataReceiver (the decision AND its private contextFor pin)
//   lib/population-history           createPopulationHistory (the driver)
//   lib/population-history-transport createHistoryTransport (the fixed-shape transport)
//   lib/api/population.js            the REAL POST /api/population/interest handler
//   lib/api/population-history.js    the REAL POST /api/population/history handler
//
// THIN, AND HONEST ABOUT IT. Three routes are served (interest, history, identity-only manifest) —
// never the owner control surface, never a caller SQL/op wire, never an arbitrary path/URL proxy. The
// only test-only affordances are the static pool bearer + `X-CTM-Instance-Id` authentication fixture
// below and the runtime's `allowAmbient: () => true` injection; production's own deploy guard is
// untouched (this work changes no production file).
//
// IPC IS CLOSED AND CAUSAL. Parent -> {type:'command', id, cmd, args}; child -> {type:'result', id,
// ok, value|error}; the ready and closed acknowledgements travel the same causal channel. No sleeps
// and no polling: every verdict is a returned value, a stored row or a real HTTP status.

const fs = require('node:fs');
const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');

const { STORAGE_BRAND_HEADER } = require('@memda/shared/storage-brand');
// The CANONICAL poll helper (tools/wait-for): a causal completion barrier with the tier's own hang
// guard as its default — never a sleep and never a caller-chosen short timeout.
const { waitFor } = require('../../../../tools/wait-for');

const POOL_BEARER = 'mh-pool-bearer-test-only';
const STORAGE_BRAND = 'memda';
const INTEREST_PATH = '/api/population/interest';

const config = JSON.parse(process.env.CTM_POP_NET || '{}');
const INSTANCE_ID = String(config.instanceId || '');
const DATA_DIR = String(config.dataDir || '');
const HOME_DIR = String(config.home || '');
const REQUESTED_PORT = Number.isSafeInteger(Number(config.port)) ? Number(config.port) : 0;
// The topology THIS machine was last configured with, retained by the parent across a restart. It is
// only ever used to REHYDRATE the ephemeral composition (see rehydrateTopology) — never to re-commit
// the durable role or assignment, which a restarted process must LOAD from its own database.
const RETAINED_TOPOLOGY = config.topology && typeof config.topology === 'object' ? config.topology : null;

if (!INSTANCE_ID || !DATA_DIR || !HOME_DIR) {
  throw new Error('population-network-child: CTM_POP_NET must name instanceId, dataDir and home');
}

// The child's OWN filesystem identity: an isolated $HOME (so `os.homedir()` inside the native applier
// lands in scratch space) and this box's own data dir.
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(HOME_DIR, { recursive: true });
process.env.HOME = HOME_DIR;
process.env.CTM_DATA_DIR = DATA_DIR;
process.env.CTM_INSTANCE_ID = INSTANCE_ID;
// The journal needs NO env peer list: an owner-pinned assignment alone turns its producers
// on, so the fixture never configures ambient CTM sync peers.
delete process.env.CTM_SYNC_PEERS;

// The clone lifecycle belongs to the SHARED helper, never to this fixture's own copy of it. A FIRST
// boot clones the current-schema template and records a witness; a RESTARTING process (same dataDir,
// same id, same port) reopens the SAME durable database through that witness. `cloneDb` refuses an
// existing target BY DESIGN — overlaying it would destroy saved state — and a bare `initDb` is not
// reachable from here at all.
const tempDb = require('./temp-db');
if (typeof process.env.CTM_TEST_TMP_ROOT !== 'string' || process.env.CTM_TEST_TMP_ROOT === '') {
  // No fallback: a fixture that cannot prove it is inside the runner's scratch root must not clone at all.
  throw new Error('population-network-child: CTM_TEST_TMP_ROOT is required (the brokered runner provides it)');
}
const WITNESS_PATH = path.join(DATA_DIR, 'clone.witness.json');
const EXISTING_CLONE = fs.existsSync(WITNESS_PATH);
// Literal, relative requires only: the repo's dynamic-require lint treats a COMPUTED require specifier
// as an undeclared dynamic site, so each of these is the real relative path from THIS file —
// `packages/ctm/tests/helpers/` -> `packages/ctm/`.
const db = require('../../db');
if (EXISTING_CLONE) {
  if (typeof tempDb.reopenClonedDbFromWitness !== 'function') {
    throw new Error('population-network-child: tests/helpers/temp-db.js must export reopenClonedDbFromWitness (companion seam)');
  }
  tempDb.reopenClonedDbFromWitness(db, WITNESS_PATH);
} else {
  if (typeof tempDb.recordClonedDbWitness !== 'function') {
    throw new Error('population-network-child: tests/helpers/temp-db.js must export recordClonedDbWitness (companion seam)');
  }
  tempDb.cloneDb(DATA_DIR, { dbModule: db });
  tempDb.recordClonedDbWitness(db.getDbPath(), WITNESS_PATH);
}
// The IDENTITY this process actually opened, read from the database itself — never the config echo a
// caller handed us. A mismatch is fatal: the fixture must never act as a machine it is not.
const ACTUAL_INSTANCE_ID = String(db.getCurrentHostedInstanceIdStrict() || '');
if (ACTUAL_INSTANCE_ID !== INSTANCE_ID) {
  throw new Error(`population-network-child: opened identity ${ACTUAL_INSTANCE_ID || '(none)'} but was configured as ${INSTANCE_ID}`);
}

const populationRuntimeModule = require('../../lib/population-runtime');
const populationConfiguration = require('../../lib/population-configuration');
const hubRole = require('../../lib/hub-role');
const { createDataReceiver } = require('../../lib/population-data-receiver');
const { createPopulationHistory } = require('../../lib/population-history');
const historyTransportModule = require('../../lib/population-history-transport');
const { assignmentDigest } = require('../../lib/population-contract');
const { dispatchApi } = require('../../lib/api-router');
const populationApi = require('../../lib/api/population');
const historyApi = require('../../lib/api/population-history');

const { createPopulationRuntime, createInterestTransport } = populationRuntimeModule;

// The history transport's identity probe dials the SYNC-scoped alias of the manifest
// handler, so this fixture serves and classifies THAT path — taken from the transport itself, never a
// second copy of the literal, so the two can never drift.
const MANIFEST_PATH = historyTransportModule.MANIFEST_PATH;

// ------------------------------------------------------------------------------------------------
// The fixture's own state
// ------------------------------------------------------------------------------------------------

let poolId = '';
let rows = []; // verified fixture rows: [{ instanceId, enabled, url }]
// The two production sources that are NOT the same thing: the machine REGISTRY rows above, and the
// POOL FILE's membership list. Keeping them separate is what lets the qualification probe the real
// receiver's OWN caller proof (pool.isCurrent/isMember + registry) independently of this fixture's
// authentication gate.
let poolMembers = [];
let runtime = null;
let receiver = null;
let driver = null;
let interestTransport = null;
let historyTransport = null;
let boundPort = 0;
// True only for a process that reopened an existing clone and rebuilt its composition from the retained
// topology (a same-database restart) instead of committing a fresh role/assignment.
let rehydrated = false;
// The routes land exactly once per process (the interest module's registry has no idempotence guard).
let routesRegistered = false;
// The fetch-boundary byte ledger: counts, coarse domain labels and identities ONLY. Never a body, a
// token, or a header value other than the sender's instance id.
const ledger = [];
const realFetch = globalThis.fetch;

function rowFor(instanceId) {
  const wanted = String(instanceId || '');
  return rows.find((row) => row.instanceId === wanted) || null;
}

function headerOf(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const want = String(name).toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === want) {
      const raw = Array.isArray(headers[key]) ? headers[key][0] : headers[key];
      return typeof raw === 'string' ? raw : '';
    }
  }
  return '';
}

function targetForOrigin(origin) {
  const match = rows.find((row) => row.url === origin);
  return match ? match.instanceId : '';
}

/**
 * The ONE wrapped real fetch. It measures the ACTUAL encoded request body at the wire boundary and
 * classifies it into the protocol's own coarse vocabulary — manifest / interest / history-control /
 * history-checkpoint / history-data. The body is parsed to read its `op` and entry count and is then
 * dropped: no content, no token and no header beyond the sender id is ever retained.
 */
async function fixtureFetch(url, options = {}) {
  const parsed = new URL(String(url));
  const body = options.body;
  const bytes = typeof body === 'string'
    ? Buffer.byteLength(body, 'utf8')
    : (Buffer.isBuffer(body) ? body.length : 0);
  let domain = 'other';
  if (parsed.pathname === MANIFEST_PATH) {
    domain = 'manifest';
  } else if (parsed.pathname === INTEREST_PATH) {
    domain = 'interest';
  } else if (parsed.pathname === historyTransportModule.HISTORY_PATH) {
    let op = '';
    let entryCount = 0;
    try {
      const decoded = JSON.parse(String(body || '{}'));
      op = String((decoded && decoded.op) || '');
      entryCount = Array.isArray(decoded && decoded.entries) ? decoded.entries.length : 0;
    } catch { op = ''; }
    if (op === 'cursor') domain = 'history-control';
    else if (op === 'replica' && entryCount === 0) domain = 'history-checkpoint';
    else domain = 'history-data';
  }
  ledger.push({
    domain,
    method: String(options.method || 'GET'),
    path: parsed.pathname,
    bytes,
    sender: headerOf(options.headers, 'x-ctm-instance-id'),
    target: targetForOrigin(parsed.origin),
    origin: parsed.origin,
  });
  return realFetch(url, options);
}

function poolPeerHeaders() {
  // The static, test-only pool bearer plus this box's OWN authenticated instance id. Production
  // resolves both from the machine pool and the auth context; this thin fixture substitutes a fixed
  // string for the credential and keeps every identity decision downstream of it in the REAL handlers.
  return { authorization: 'Bearer ' + POOL_BEARER, 'X-CTM-Instance-Id': INSTANCE_ID };
}

// ------------------------------------------------------------------------------------------------
// Composition
// ------------------------------------------------------------------------------------------------

function digest() {
  const current = populationConfiguration.currentPopulationConfiguration();
  if (!current || current.configured !== true || !current.assignment) return '';
  return assignmentDigest(current.assignment);
}

function buildComposition() {
  if (!interestTransport) {
    interestTransport = createInterestTransport({
      machineRow: (id) => rowFor(id),
      peerHeadersFor: () => poolPeerHeaders(),
      selfInstanceId: () => INSTANCE_ID,
      fetch: fixtureFetch,
    });
  }
  // A RE-configure merges rather than replaces — exactly production's own contract — so a later
  // topology edit (a disabled row, a changed pool membership) never refunds a round, drops an
  // admission or loses an ACK.
  const runtimeDeps = {
    configuration: () => populationConfiguration.currentPopulationConfiguration(),
    selfInstanceId: () => INSTANCE_ID,
    poolId: () => poolId,
    role: () => hubRole.currentHubRole(),
    machineRow: (id) => rowFor(id),
    // FIXTURE ONLY: production's deploy guard is allowAmbient's own default (false). This thin process
    // has no deploy marker, so the fixture injects the one true value HERE and changes no production
    // file and no production default.
    allowAmbient: () => true,
    sendInterest: (targetId, body) => interestTransport.sendInterest(targetId, body),
  };
  if (!runtime) runtime = createPopulationRuntime(runtimeDeps);
  else runtime.configure(runtimeDeps);
  if (!receiver) {
    receiver = createDataReceiver({
      configuration: () => populationConfiguration.currentPopulationConfiguration(),
      poolId: () => poolId,
      selfInstanceId: () => INSTANCE_ID,
      role: () => hubRole.currentHubRole(),
      responsibilities: () => hubRole.currentMachineResponsibilities(),
      runtime: () => runtime,
      db,
    });
  }
  if (!historyTransport) {
    historyTransport = historyTransportModule.createHistoryTransport({
      fetchImpl: fixtureFetch,
      peerHeadersFor: () => poolPeerHeaders(),
      selfInstanceId: INSTANCE_ID,
      assignmentDigest: digest(),
      storageBrand: STORAGE_BRAND,
    });
  }
  if (!driver) {
    driver = createPopulationHistory({
      db,
      // An ASYNC Promise adapter over the owner's own bound action: the driver's awaits are exercised
      // even though this in-process store answers synchronously.
      owner: async (op, args) => db.populationHistoryMutate(op, args),
      transport: historyTransport,
      selfInstanceId: () => INSTANCE_ID,
      storageBrand: STORAGE_BRAND,
      runtime,
      configuration: populationConfiguration,
      // The ACTUAL boot shape of both seams: the hub-role FACADE (a `currentHubRole()` provider, so
      // the driver resolves the role fresh on every tick instead of reading a stale captured copy —
      // no per-tick override is passed), and the canonical `{machines}` registry answer that
      // lib/machine-registry.listMachines(deps) really gives.
      hubRole,
      machineRegistry: { listMachines: () => ({ machines: rows, hubNetworkSuspect: null }) },
    });
    // No autonomous timer: the driver's start() only opens its stopped fence, and every tick below is
    // an explicit parent-driven call.
    driver.start();
  }
}

// ------------------------------------------------------------------------------------------------
// The thin authentication fixture + the three served routes
// ------------------------------------------------------------------------------------------------

function bearerOf(req) {
  const header = String((req && req.headers && req.headers.authorization) || '');
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : '';
}

/**
 * The static credential AND a registered, ENABLED sender id, both required before `req.ctmAuth` is
 * set. Anything else leaves `req.ctmAuth` unset, so the REAL handlers refuse it — this fixture never
 * invents a principal.
 */
function authenticatedSender(req) {
  if (bearerOf(req) !== POOL_BEARER) return '';
  const sender = String((req.headers && req.headers['x-ctm-instance-id']) || '');
  const row = rowFor(sender);
  if (!row || row.enabled !== true) return '';
  return sender;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function createServer() {
  return http.createServer(async (req, res) => {
    // The brand lane is stamped on EVERY reply, exactly like the production routes this fronts: the
    // dialling transport refuses a reply without it (shared/storage-brand.replyStorageBrandMismatch).
    res.setHeader(STORAGE_BRAND_HEADER, STORAGE_BRAND);
    const url = new URL(String(req.url || '/'), 'http://127.0.0.1');
    if (url.pathname === MANIFEST_PATH && req.method === 'GET') {
      // Identity-only, exact, and nothing else: this pin must name THIS child and no other.
      sendJson(res, 200, { ok: true, instanceId: INSTANCE_ID });
      return;
    }
    const sender = authenticatedSender(req);
    if (sender) {
      req.ctmAuth = {
        authenticated: true,
        source: 'peer-control',
        scopes: ['peer-control'],
        peerInstanceId: sender,
      };
    }
    let handled = false;
    try {
      handled = await dispatchApi(req, res, url);
    } catch (error) {
      if (!res.headersSent) sendJson(res, 500, { ok: false, code: 'fixture_route_failed' });
      else if (!res.writableEnded) res.end();
      process.stderr.write(`[${INSTANCE_ID}] route ${req.method} ${url.pathname} failed: ${String(error && error.message)}\n`);
      return;
    }
    if (!handled) sendJson(res, 404, { ok: false, code: 'not_found' });
  });
}

// ------------------------------------------------------------------------------------------------
// Commands (the closed set)
// ------------------------------------------------------------------------------------------------

function commitRole(role) {
  const current = db.hubRoleStoreMutate('read', {}).role;
  const revision = current ? Number(current.revision) || 0 : 0;
  // The REAL durable role commit — the same owner action lib/hub-role.js's own setHubRole drives.
  db.hubRoleStoreMutate('commit', {
    requestId: `mh-role-${INSTANCE_ID}-${revision + 1}`,
    actorPrincipalId: 'mh-owner',
    preflightId: 'mh-preflight',
    expectedRevision: revision,
    enabled: role.enabled === true,
    historyMode: String(role.historyMode || 'existing'),
    coordinatorIds: [],
  });
}

function commitAssignment(assignment) {
  const current = db.hubRoleStoreMutate('populationRead', {}).population;
  db.hubRoleStoreMutate('populationSet', {
    assignment,
    expectedRevision: current ? Number(current.revision) || 0 : 0,
  });
}

/** The DURABLE role revision this box's own database currently holds (-1 when there is no row yet). */
function readRoleRevision() {
  const current = db.hubRoleStoreMutate('read', {}).role;
  return current && Number.isFinite(Number(current.revision)) ? Number(current.revision) : -1;
}

/** The DURABLE assignment revision this box's own database currently holds (-1 when there is none). */
function readAssignmentRevision() {
  const current = db.hubRoleStoreMutate('populationRead', {}).population;
  return current && Number.isFinite(Number(current.revision)) ? Number(current.revision) : -1;
}

/**
 * Apply the fixture's own EPHEMERAL topology state (the pool id, the verified rows this box may name
 * and the pool-file membership). Nothing here is persisted: these are the process-local inputs the
 * REAL facades, transports and handlers are composed from.
 */
function applyTopology(args = {}) {
  poolId = String(args.poolId || '');
  rows = Array.isArray(args.rows) ? args.rows.map((row) => ({ ...row })) : [];
  poolMembers = Array.isArray(args.poolMembers) ? args.poolMembers.map((id) => String(id)) : rows.map((row) => row.instanceId);
}

/** The ACTUAL facades: their own configure(deps) plus their own boot READ of the durable state. */
async function loadFacades() {
  populationConfiguration.configure({
    db,
    selfInstanceId: () => INSTANCE_ID,
    poolId: () => poolId,
    knownMachineIds: () => rows.map((row) => row.instanceId),
  });
  await populationConfiguration.load();
  hubRole.configure({ db, selfInstanceId: () => INSTANCE_ID });
  await hubRole.load();
}

/** Rebuild the ephemeral composition and (re)point the REAL routes at it, exactly once per process. */
function configureRoutes() {
  buildComposition();
  // The interest API's `register()` is NOT idempotent (the router refuses a duplicate exact route), so
  // it lands exactly ONCE per process; only the DEPS are refreshed on every reconfiguration.
  // `lib/api/population-history.js` is already idempotent, and both are configured here each time.
  populationApi.configure({ runtime, readJsonRequestBody: null, sendJsonResponse: null });
  historyApi.configure({
    db,
    populationReceiver: receiver,
    storageBrand: STORAGE_BRAND,
    // The ACTUAL boot shape of both API seams: a LAZY pool provider (production is
    // `() => require('../machine-pool').getMachinePool()`), and the canonical `{machines}` registry
    // answer — not a bare array and not a hand-rolled alternate DTO.
    pool: () => ({
      isCurrent: (bearer) => bearer === POOL_BEARER,
      isMember: (id) => poolMembers.includes(String(id)),
    }),
    machineRegistry: { listMachines: () => ({ machines: rows, hubNetworkSuspect: null }) },
    selfInstanceId: () => INSTANCE_ID,
    historyProducer: driver,
  });
  if (!routesRegistered) {
    routesRegistered = true;
    populationApi.register();
    historyApi.register();
  }
}

/**
 * REHYDRATE — the explicit SAME-DATABASE RESTART branch. A restarted process reopens the SAME durable
 * database, so the durable role and the owner-pinned assignment are ALREADY there: this path loads
 * them through the REAL facades and rebuilds only the EPHEMERAL composition (runtime, receiver,
 * interest/history transports, route deps, pool rows) from the topology the parent retained for this
 * machine. It NEVER calls commitRole/populationSet — re-committing would rewrite (and so mask) the
 * very durable state the restart is supposed to prove.
 */
async function rehydrateTopology(args = {}) {
  applyTopology(args);
  await loadFacades();
  configureRoutes();
  rehydrated = true;
  return {
    ok: true,
    rehydrated: true,
    instanceId: INSTANCE_ID,
    actualInstanceId: ACTUAL_INSTANCE_ID,
    port: boundPort,
    digest: digest(),
    role: hubRole.currentHubRole(),
    configuration: populationConfiguration.currentPopulationConfiguration(),
  };
}

/** FIRST boot: the durable role + assignment really are committed here (the real owner ops). */
async function configureTopology(args = {}) {
  applyTopology(args);
  commitRole(args.role || {});
  commitAssignment(args.assignment);
  await loadFacades();
  configureRoutes();
  return {
    ok: true,
    instanceId: INSTANCE_ID,
    actualInstanceId: ACTUAL_INSTANCE_ID,
    port: boundPort,
    digest: digest(),
    role: hubRole.currentHubRole(),
    configuration: populationConfiguration.currentPopulationConfiguration(),
  };
}

/**
 * Seed ONE leaf-local fixture row set: a distinct folder, prompt, session, agent session and a REAL
 * tiny JSONL transcript on disk, with this box as BOTH the birth origin and the current owner. The
 * driver's own `seed` phase then bootstraps them into the owner journal — nothing is pre-populated in
 * any replica, cursor or fanout state.
 */
async function seedFixture(args = {}) {
  const sessionId = String(args.sessionId || '');
  const agentSessionId = String(args.agentSessionId || '');
  const folderName = String(args.folderName || '');
  const promptTitle = String(args.promptTitle || '');
  const cwd = String(args.cwd || '');
  const jsonl = String(args.jsonl || '');
  const jsonlPath = String(args.jsonlPath || '');
  fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
  fs.writeFileSync(jsonlPath, jsonl, { mode: 0o600 });
  const bytes = Buffer.byteLength(jsonl, 'utf8');
  if (String(args.mode || 'bootstrap') === 'incremental') {
    // The PRODUCTION incremental producers, exactly as a live box mints new history after its
    // bootstrap has already completed: the legacy outbox hooks capture these into the journal. The
    // metadata rows are still written first so the session is real on both sides.
    db.dbFor('ctm_sessions').prepare(`INSERT OR REPLACE INTO ctm_sessions (id, provider, cwd, origin_instance_id, current_owner_instance_id, updated_at)
      VALUES (?, 'claude', ?, ?, ?, datetime('now'))`).run(sessionId, cwd, INSTANCE_ID, INSTANCE_ID);
    db.dbFor('agent_sessions').prepare(`INSERT OR REPLACE INTO agent_sessions (agent_session_id, ctm_session_id, provider, provider_resume_id, jsonl_path)
      VALUES (?, ?, 'claude', ?, ?)`).run(agentSessionId, sessionId, agentSessionId, jsonlPath);
    db.dbFor('transcript_files').prepare(`INSERT OR REPLACE INTO transcript_files
        (jsonl_path, agent_session_id, ctm_session_id, provider, size, updated_at)
      VALUES (?, ?, ?, 'claude', ?, datetime('now'))`).run(jsonlPath, agentSessionId, sessionId, bytes);
    db.setSetting(`mh.incremental.${sessionId}`, { folderName, promptTitle });
    db.addStartupTask(sessionId, `mh ${sessionId}`, 'echo', [], cwd, null, 'pty', null);
    // The STOPPED transition is the PRODUCTION one (`markStartupTaskExited`).
    // It no longer runs the transcript-file producer it used to run, so the
    // transition journals ZERO transcript entities now. Wait for the
    // row to actually reach `exited` (the production write), then report what the journal holds — the
    // parent asserts the transcript count is 0 rather than taking it on trust. No sleep, no fixed count.
    db.markStartupTaskExited(sessionId);
    await waitFor(() => String(db.dbFor('startup_tasks')
      .prepare('SELECT status FROM startup_tasks WHERE ctm_session_id = ?').get(sessionId)?.status || '') === 'exited', {
      label: `${INSTANCE_ID} moved ${sessionId} to exited`,
    });
    const transcriptEntries = Number(db.dbFor('population_history_entries').prepare(`
      SELECT COUNT(*) AS n FROM population_history_entries
       WHERE pool_id = ? AND source_instance_id = ?
         AND entity_type IN ('transcript_file', 'transcript_manifest')
    `).get(poolId, INSTANCE_ID)?.n || 0);
    const journaled = db.dbFor('population_history_entries').prepare(
      'SELECT COUNT(*) AS n FROM population_history_entries WHERE pool_id = ? AND source_instance_id = ?',
    ).get(poolId, INSTANCE_ID).n;
    const startupStatus = String(db.dbFor('startup_tasks')
      .prepare('SELECT status FROM startup_tasks WHERE ctm_session_id = ?').get(sessionId)?.status || '');
    return {
      ok: true,
      mode: 'incremental',
      instanceId: INSTANCE_ID,
      sessionId,
      agentSessionId,
      jsonlPath,
      bytes,
      // Read back from THIS box's own row, so the parent never has to take the transition on trust.
      startupStatus,
      journaled: Number(journaled) || 0,
      // The count the parent asserts is ZERO.
      transcriptEntries,
    };
  }
  db.dbFor('folders').prepare('INSERT INTO folders (name, origin_instance_id, current_owner_instance_id) VALUES (?, ?, ?)')
    .run(folderName, INSTANCE_ID, INSTANCE_ID);
  db.dbFor('prompts').prepare('INSERT INTO prompts (title, content, origin_instance_id, current_owner_instance_id) VALUES (?, ?, ?, ?)')
    .run(promptTitle, `${promptTitle} body`, INSTANCE_ID, INSTANCE_ID);
  db.dbFor('ctm_sessions').prepare(`INSERT OR REPLACE INTO ctm_sessions (id, provider, cwd, origin_instance_id, current_owner_instance_id, updated_at)
    VALUES (?, 'claude', ?, ?, ?, datetime('now'))`).run(sessionId, cwd, INSTANCE_ID, INSTANCE_ID);
  db.dbFor('agent_sessions').prepare(`INSERT OR REPLACE INTO agent_sessions (agent_session_id, ctm_session_id, provider, provider_resume_id, jsonl_path)
    VALUES (?, ?, 'claude', ?, ?)`).run(agentSessionId, sessionId, agentSessionId, jsonlPath);
  db.dbFor('transcript_files').prepare(`INSERT OR REPLACE INTO transcript_files
      (jsonl_path, agent_session_id, ctm_session_id, provider, size, updated_at)
    VALUES (?, ?, ?, 'claude', ?, datetime('now'))`).run(jsonlPath, agentSessionId, sessionId, bytes);
  // A STOPPED session is what the raw-file bootstrap ships (a running session is not copied
  // mid-run), so the startup task is created and then moved to `exited`.
  db.addStartupTask(sessionId, `mh ${sessionId}`, 'echo', [], cwd, null, 'pty', null);
  db.dbFor('startup_tasks').prepare('UPDATE startup_tasks SET status = ?, origin_instance_id = ?, current_owner_instance_id = ? WHERE ctm_session_id = ?')
    .run('exited', INSTANCE_ID, INSTANCE_ID, sessionId);
  return { ok: true, instanceId: INSTANCE_ID, sessionId, agentSessionId, jsonlPath, bytes };
}

async function tickInterest() {
  const result = await runtime.tick();
  return { ok: true, result, snapshot: runtime.snapshot() };
}

async function tickHistory() {
  // NO override: the driver was wired with the ACTUAL hub-role facade at creation, so it resolves the
  // CURRENT role itself on every tick. Passing a captured role value here would pin a stale copy.
  const result = await driver.tick();
  return { ok: true, result };
}

function countOf(table, sql, params = []) {
  return Number(db.dbFor(table).prepare(sql).get(...params)?.n || 0);
}

function sha256OfFile(filePath) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Everything the parent asserts on, read from THIS box's own real database and filesystem. Applied
 * file paths come from the DATABASE provenance rows (`sync_transcript_replicas.jsonl_path`), never
 * from a path the test guessed.
 */
function inspect() {
  // The journal's DDL is opened LAZILY by the production store (its own `handle()` → `ensureHistory`),
  // on the FIRST owner op — and a box may be inspected before its owner has produced anything (the
  // topology phase), so a bare SQL read here hit `no such table: population_history_entries`. Run the
  // REAL `status` owner op FIRST: an explicit diagnostic of this box's own assignment read-back that
  // also opens the schema through production code. No fabricated counts and no readiness claim — the
  // readiness value below is still the driver's own snapshot, and every count is still read from rows.
  let historyStatus = null;
  if (poolId) {
    try {
      historyStatus = db.populationHistoryMutate('status', { poolId });
    } catch (error) {
      historyStatus = { ok: false, code: String((error && error.code) || ''), error: String(error && error.message) };
    }
  }
  // Every read goes through the CANONICAL per-table resolver (`dbFor`), never a bare domain handle: the
  // journal, the session mirror and the transcript side are all classified tables.
  // The split-migration's OWN progress ledger (`ctm_domain_split_state`, classified 'firehose' — it is
  // physically resident in the BASE file), read through the same canonical resolver, so the parent can
  // see this box's real classification health. A non-null `classification_error` means the box booted
  // with a MIS-CLASSIFIED schema and the domain is PARKED; the qualification asserts on this, so it can
  // never pass over a parked core. A genuinely absent table (split disabled) is reported as ABSENT
  // rather than as a clean classification — the parent asserts which of the two it saw.
  const splitState = (() => {
    try {
      return {
        present: true,
        rows: db.dbFor('ctm_domain_split_state').prepare(`
          SELECT domain, phase, classification_hash AS classificationHash,
                 classification_error AS classificationError, flipped_at AS flippedAt
            FROM ctm_domain_split_state ORDER BY domain
        `).all(),
      };
    } catch (error) {
      if (!/no such table/i.test(String((error && error.message) || ''))) throw error;
      return { present: false, rows: [] };
    }
  })();
  const entryCounts = db.dbFor('population_history_entries').prepare(
    'SELECT source_instance_id AS id, COUNT(*) AS n, MIN(source_seq) AS lo, MAX(source_seq) AS hi FROM population_history_entries WHERE pool_id = ? GROUP BY source_instance_id ORDER BY source_instance_id',
  ).all(poolId);
  const entryHashes = db.dbFor('population_history_entries').prepare(
    'SELECT source_instance_id AS sourceInstanceId, source_seq AS sourceSeq, entity_type AS entityType, entry_sha256 AS sha256 FROM population_history_entries WHERE pool_id = ? ORDER BY source_instance_id, source_seq',
  ).all(poolId);
  const fanout = db.dbFor('population_history_fanout').prepare(
    'SELECT fanout_seq AS fanoutSeq, source_instance_id AS sourceInstanceId, source_seq AS sourceSeq FROM population_history_fanout WHERE pool_id = ? ORDER BY fanout_seq',
  ).all(poolId);
  const sources = db.dbFor('population_history_sources').prepare(
    'SELECT source_instance_id AS sourceInstanceId, last_seq AS lastSeq, seed_phase AS seedPhase, seed_done AS seedDone FROM population_history_sources WHERE pool_id = ? ORDER BY source_instance_id',
  ).all(poolId);
  const replica = db.dbFor('population_history_replicas').prepare(
    'SELECT primary_instance_id AS primaryInstanceId, last_seq AS lastSeq FROM population_history_replicas WHERE pool_id = ?',
  ).all(poolId);
  const replicas = db.dbFor('sync_transcript_replicas').prepare(
    'SELECT agent_session_id AS agentSessionId, jsonl_path AS jsonlPath, sha256, bytes FROM sync_transcript_replicas WHERE instance_id = ? ORDER BY agent_session_id',
  ).all(INSTANCE_ID).map((row) => ({ ...row, fileSha256: sha256OfFile(row.jsonlPath), fileExists: fs.existsSync(row.jsonlPath) }));
  const sessions = db.dbFor('agent_sessions').prepare(
    'SELECT agent_session_id AS agentSessionId, ctm_session_id AS ctmSessionId, jsonl_path AS jsonlPath FROM agent_sessions ORDER BY agent_session_id',
  ).all();
  const folders = db.dbFor('folders').prepare("SELECT id, name FROM folders WHERE name LIKE 'mh-%' ORDER BY id").all();
  const prompts = db.dbFor('prompts').prepare("SELECT id, title FROM prompts WHERE title LIKE 'mh %' ORDER BY id").all();
  const startup = db.dbFor('startup_tasks').prepare('SELECT ctm_session_id AS ctmSessionId, status FROM startup_tasks ORDER BY ctm_session_id').all();
  return {
    ok: true,
    instanceId: INSTANCE_ID,
    actualInstanceId: ACTUAL_INSTANCE_ID,
    port: boundPort,
    dataDir: DATA_DIR,
    home: HOME_DIR,
    historyStatus,
    rehydrated,
    splitState,
    role: hubRole.currentHubRole(),
    // The DURABLE revisions this box read back from its own database. A restart must LOAD the same ones
    // (rehydrate), never commit new ones — the parent asserts exactly that, so "rehydrated" cannot be
    // satisfied by silently re-writing the role or the assignment.
    roleRevision: readRoleRevision(),
    assignmentRevision: readAssignmentRevision(),
    digest: digest(),
    runtime: runtime ? runtime.snapshot() : null,
    history: driver ? driver.snapshot() : null,
    transport: historyTransport ? historyTransport.snapshot() : null,
    ledger,
    counts: {
      entries: countOf('population_history_entries', 'SELECT COUNT(*) AS n FROM population_history_entries WHERE pool_id = ?', [poolId]),
      fanout: countOf('population_history_fanout', 'SELECT COUNT(*) AS n FROM population_history_fanout WHERE pool_id = ?', [poolId]),
      ownEntries: countOf('population_history_entries', 'SELECT COUNT(*) AS n FROM population_history_entries WHERE pool_id = ? AND source_instance_id = ?', [poolId, INSTANCE_ID]),
    },
    entryCounts,
    entryHashes,
    fanout,
    sources,
    replica,
    replicas,
    sessions,
    folders,
    prompts,
    startup,
  };
}

async function stop() {
  try { if (driver) driver.stop(); } catch { /* a stopped driver is already stopped */ }
  try { if (runtime) runtime.stop(); } catch { /* a stopped runtime is already stopped */ }
  await new Promise((resolve) => { server.close(resolve); });
  try { db.closeDb({ checkpointMode: 'TRUNCATE' }); } catch { /* best-effort teardown */ }
  return { ok: true, instanceId: INSTANCE_ID, port: boundPort };
}

const COMMANDS = {
  configureTopology: (args) => configureTopology(args),
  // The explicit reopen/rehydrate branch: load the DURABLE role + assignment this database already
  // holds and rebuild only the ephemeral composition. Exposed so a caller (or a test) can drive it
  // directly instead of relying on the boot path.
  rehydrateTopology: (args) => rehydrateTopology(args || RETAINED_TOPOLOGY || {}),
  seedFixture: (args) => seedFixture(args),
  tickInterest: () => tickInterest(),
  tickHistory: () => tickHistory(),
  inspect: () => inspect(),
  stop: () => stop(),
};

// ------------------------------------------------------------------------------------------------
// Boot
// ------------------------------------------------------------------------------------------------

const server = createServer();
let stopping = false;

/** Send one IPC message; the optional callback IS the flush acknowledgement. */
function send(message, callback) {
  const done = typeof callback === 'function' ? callback : () => {};
  if (typeof process.send !== 'function') {
    done(null);
    return;
  }
  process.send(message, (error) => done(error || null));
}

process.on('message', async (message) => {
  if (!message || message.type !== 'command') return;
  const { id, cmd, args } = message;
  const handler = COMMANDS[String(cmd || '')];
  if (!handler) {
    send({ type: 'result', id, ok: false, error: { message: `unknown command: ${cmd}`, code: 'unknown_command' } });
    return;
  }
  try {
    const value = await handler(args);
    if (cmd === 'stop' && !stopping) {
      stopping = true;
      // Both acknowledgements are FLUSHED, in order, before the channel closes: `result` first (the
      // stop really happened — HTTP server closed, drivers stopped, database closed), then `closed`.
      // An exit placed BEFORE these two writes is what truncates them (the child then vanishes and the
      // parent waits forever on an acknowledgement that was never flushed) — hence the strict order:
      // close the HTTP surface, close the database, flush `result`, flush `closed`, drop the channel.
      await new Promise((resolve) => send({ type: 'result', id, ok: true, value }, resolve));
      await new Promise((resolve) => send({ type: 'closed', id }, resolve));
      if (typeof process.disconnect === 'function' && process.connected) process.disconnect();
      // Only now, with BOTH acks already flushed (each awaited), is the exit safe: it cannot truncate a
      // pending write, and it guarantees the parent's causal stop is never left waiting on a handle.
      process.exit(0);
      return;
    }
    send({ type: 'result', id, ok: true, value });
  } catch (error) {
    send({
      type: 'result',
      id,
      ok: false,
      error: {
        message: String(error && error.message),
        code: String((error && error.code) || ''),
        stack: String(error && error.stack),
      },
    });
  }
});

/**
 * A RESTARTING process (same dataDir, same id, same port) reopens the same durable database, so its
 * role and assignment are already persisted — and its composition must be rebuilt from the topology the
 * parent retained, BEFORE `ready` (the parent's first post-restart command may be `tickInterest`, which
 * needs the runtime). A FIRST boot has no retained topology and stays entirely parent-driven.
 */
async function boot() {
  if (EXISTING_CLONE && RETAINED_TOPOLOGY) {
    try {
      await rehydrateTopology(RETAINED_TOPOLOGY);
    } catch (error) {
      send({
        type: 'fatal',
        message: `rehydrate failed: ${String(error && error.message)}`,
        code: String((error && error.code) || ''),
      });
      process.exit(1);
      return;
    }
  }
  server.listen(REQUESTED_PORT, '127.0.0.1', () => {
    boundPort = server.address().port;
    send({
      type: 'ready',
      instanceId: INSTANCE_ID,
      // The identity read back from the OPENED DATABASE, so the parent never has to trust the config echo.
      actualInstanceId: ACTUAL_INSTANCE_ID,
      restarted: EXISTING_CLONE,
      rehydrated,
      port: boundPort,
      dataDir: DATA_DIR,
      home: HOME_DIR,
    });
  });
}

boot();

server.on('error', (error) => {
  send({ type: 'fatal', message: `listen failed: ${String(error && error.message)}` });
  process.exit(1);
});

process.on('uncaughtException', (error) => {
  process.stderr.write(`[${INSTANCE_ID}] uncaught: ${String(error && error.stack)}\n`);
  send({ type: 'fatal', message: String(error && error.message) });
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  process.stderr.write(`[${INSTANCE_ID}] unhandled rejection: ${String(reason)}\n`);
  send({ type: 'fatal', message: String(reason) });
  process.exit(1);
});
