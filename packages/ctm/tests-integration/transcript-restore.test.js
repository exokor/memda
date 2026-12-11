'use strict';

// restoreUnit brings an
// archived / trashed unit back as plain files, byte-identical, and restamps the import cursors to
// the new inode so the importer neither resets nor backfills. Integration tier: real SQLite (one in-memory
// database holds the manifest AND the importer's tables), real hard links, real zstd. Every path lives under
// os.tmpdir(). The `codex` binary is NOT needed: the launch gate is proved, not a resume run.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { ensureSessionDurabilitySchema } = require('../lib/migrations/v33-session-durability');
const { ensureConversationStoreV2 } = require('../lib/conversation-store-v2');
const { ensureTranscriptTables, ingestJsonlFile } = require('../lib/transcript-store');
const { v2SourceFingerprint } = require('../lib/transcript-source-identity');
const manifest = require('../lib/transcript-manifest-store');
const archiver = require('../lib/transcript-archiver');
const transcriptSource = require('../lib/transcript-source');
const { resolveRungWithHandles } = require('../lib/resume-rung-probes');
const { enrichMissingTranscriptFailure } = require('../lib/resume-rung-enrich');
// The attach
// route now reserves a durable generation through the REAL runtime, which reserves through the
// REAL coordinator, which allocates through the runtime's durable owner op. The fixture wires
// all three in-memory (a deterministic owner op stands in for the DB-owner reservation) so the
// assertions below are about production behavior, not about a fixture-local counter.
const { createCodingSessionGenerationRuntime } = require('../lib/coding-session-generation-runtime');
const { createLaunchPlanCoordinator } = require('../lib/launch-plan-pool');
const { modelExecutionRecipeMetadata, RECIPE_ENV_KEY } = require('../lib/model-execution-recipe-metadata');
const {
  validateResumeTarget, claudeLiveTranscriptShouldRestore, restoreClaudeLiveTranscriptFromBak,
} = require('../lib/resume-preflight');
// The REAL session-create recipe exports: the attach owner must be byte-compatible with a hosted
// spawn's recipe, so a stub here would prove nothing about the attach path.
const sessionCreateProvider = require('../lib/session-create/provider-process');

const Database = loadSqliteDriver({ source: 'transcript-restore-test' });
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const opened = [];
const savedEnv = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
let scratch;
let projectsRoot;
let dataDir;
let codexDir;
let trashRoot;

test.before(() => {
  process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '1';
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-transcript-restore-'));
});
test.after(() => {
  if (savedEnv === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
  else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = savedEnv;
  transcriptSource.setDefaultManifestSource({});
  for (const db of opened) db.close();
  fs.rmSync(scratch, { recursive: true, force: true });
});
test.beforeEach(() => {
  const root = fs.mkdtempSync(path.join(scratch, 'case-'));
  projectsRoot = path.join(root, 'projects');
  dataDir = path.join(root, 'data');
  codexDir = path.join(root, 'codex-home', 'sessions');
  trashRoot = path.join(root, 'trash');
  for (const dir of [projectsRoot, dataDir, codexDir, trashRoot]) fs.mkdirSync(dir, { recursive: true });
});

function makeStore({ restamp = true } = {}) {
  const db = new Database(':memory:');
  opened.push(db);
  ensureSessionDurabilitySchema(db);
  ensureTranscriptTables(db, { skipFtsBackfill: true });
  ensureConversationStoreV2(db);
  db.exec('CREATE TABLE IF NOT EXISTS agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT)');
  return {
    db,
    store: {
      readRows: async (paths) => manifest.readRows(db, paths),
      ctmSessionIds: async (ids) => manifest.ctmSessionIds(db, ids),
      listByState: async (query) => manifest.listByState(db, query),
      rowsForUnit: async (unitId) => manifest.rowsForUnit(db, unitId),
      importCursors: async (paths) => manifest.importCursors(db, paths),
      applyArchive: async (change) => manifest.applyArchiveRows(db, change),
      restampIdentity: async (entries) => (restamp ? manifest.restampIdentity(db, entries) : { files: 0 }),
      replaceDigest: async (sourcePath, rows) => manifest.replaceDigest(db, sourcePath, rows),
    },
  };
}

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const shaOf = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const rowOf = (db, p) => db.prepare('SELECT * FROM source_archive_manifest WHERE source_path = ?').get(p);
// @test-inputs: ../server.js
// @test-inputs: ../lib/api/session-attach.js

// apiAttachSession moved VERBATIM out of server.js into lib/api/session-attach.js, where its
// server.js bindings read as `_deps.<name>` and its inline requires take the module-relative form. Append
// that module with the seam prefix stripped and its requires rebased to the server.js specifier the shim
// above dispatches on, so the extracted body keeps the exact text and call shape it had in server.js.
const movedSessionAttachSource = fs.readFileSync(path.join(__dirname, '../lib/api/session-attach.js'), 'utf8')
  .replace(/\b_deps\./g, '')
  .replace(/\nmodule\.exports = [\s\S]*$/, '')
  .replace(/require\('\.\.\//g, "require('./lib/");

function restoreMainFunction(name, deps) {
  const { extractFunctionSource } = require('../tests/helpers/source-slice');
  const text = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + movedSessionAttachSource;
  const body = extractFunctionSource(text, name).text;
  assert.equal(typeof body, 'string');
  return new Function(...Object.keys(deps), body + `\nreturn ${name};`)(...Object.values(deps));
}

test('main restore index applies only worker-prepared backup decisions with an explicit manifest handle', async () => {
  const ctxStore = makeStore();
  const home = fs.mkdtempSync(path.join(scratch, 'index-home-'));
  const dir = path.join(home, '.claude', 'projects', 'p');
  fs.mkdirSync(dir, { recursive: true });
  const live = path.join(dir, 's.jsonl');
  const bak = `${live}.bak`;
  fs.writeFileSync(bak, 'backup conversation\n');
  let syncProbes = 0;
  let applied = 0;
  let available = true;
  const decision = { livePath: live, bakPath: bak, eligible: true, live: { state: 'missing' }, bak: { state: 'file', ...fs.statSync(bak) } };
  const { applyClaudeRestoreBakDecision } = require('../lib/resume-preflight');
  const deps = {
    fs, path, serverConfig: { HOME: home, CLAUDE_CONFIG_DIR: '' }, transcriptSource,
    _mainTranscriptReads: { prepareRestoreBackups: async (candidates) => {
      assert.deepEqual(candidates, [{ livePath: live, bakPath: bak }]);
      return available ? [decision] : null;
    } },
    applyClaudeRestoreBakDecision: async (chosen, opts) => { assert.equal(opts.db, ctxStore.db); applied += 1; return applyClaudeRestoreBakDecision(chosen, opts); },
    dbModule: { getDb: () => ctxStore.db },
    claudeLiveTranscriptShouldRestore: () => { syncProbes += 1; return true; },
    // The extracted body resolves its project root through the shared resolver (the old
    // `_restoreProjectsIndex` state binding is gone). CLAUDE_CONFIG_DIR is explicitly blank here so
    // the resolver deterministically falls back to <HOME>/.claude/projects -- the dir this test builds.
    resolveClaudeProjectsRoot: require('../lib/resume-cwd').resolveClaudeProjectsRoot,
    console: { log: () => {}, error: () => {} },
  };
  const run = restoreMainFunction('_prebuildRestoreProjectsIndex', deps);
  const index = await run();
  assert.equal(syncProbes, 0);
  assert.equal(applied, 1);
  assert.equal(index.dirs.get('p').has('s.jsonl'), true);
  assert.equal(fs.readFileSync(live, 'utf8'), 'backup conversation\n');
  fs.rmSync(live);
  available = false;
  const skipped = await run();
  assert.equal(applied, 1);
  assert.equal(skipped.dirs.get('p').has('s.jsonl'), false, 'unavailable recovery does not invent a live basename');
  assert.equal(fs.existsSync(live), false);
});

function attachHarness({
  decisions, metadata, entries = ['project'], applyResult, parsedTitle = 'Worker title', dirError = null,
  generation = 41, allocationError = null, sessionCreateProvider: provider = sessionCreateProvider,
  spawnOk = false,
} = {}) {
  const calls = [];
  const diagnostics = [];
  const reservations = [];
  const spawnOptions = [];
  const observations = [];
  const headlessMessages = [];
  const sessions = new Map();
  let attempts = 0;
  let prepareAttempts = 0;
  // The attach route must hand its durable identity to the SAME atomic helper the create path uses
  // (server.js's createSessionWithStartupTaskWithRetry: startup_tasks + ctm_sessions/agent_sessions in
  // one transaction) and expose that helper's own promise on the live session. The fixture owns the
  // promise so a test can prove both PTY handlers are installed while the write is still in flight --
  // no sleep, no second caller-invented promise, no await between spawn and handler registration.
  const createPayloads = [];
  let persistenceSettles = 0;
  let settlePersistenceWrite;
  const persistencePromise = new Promise((resolve) => {
    settlePersistenceWrite = (value) => { persistenceSettles += 1; resolve(value); };
  });
  const pty = { pid: 4242, hostPid: null, handlers: {}, onStartedHandler: null, starts: 0 };

  // The wiring server.js uses verbatim: the runtime reserves THROUGH the coordinator and the
  // coordinator allocates THROUGH the runtime's durable owner op. Both closures are lazy, so the
  // declaration order below cannot matter (server.js relies on exactly that ordering).
  let runtime; let coordinator;
  runtime = createCodingSessionGenerationRuntime({
    requestOwner: async (operation, payload) => {
      calls.push('reserve');
      reservations.push({ operation, payload });
      if (allocationError) throw allocationError;
      return { generation };
    },
    getSession: (id) => sessions.get(id),
    sessionCreateProvider: provider,
    // The runtime's diagnostic reasons are already namespaced ('generation-reserve-failed',
    // 'generation-invalid', 'attach-owner-unavailable', ...) -- record them RAW. Prefixing here
    // would make the fixture assert on a name production never emits.
    reportDiagnostic: ({ reason, detail }) => diagnostics.push({ reason: String(reason || ''), detail: String(detail || '') }),
    reserve: (sessionId, minimumGeneration) => coordinator.reserveGeneration(sessionId, minimumGeneration),
  });
  coordinator = createLaunchPlanCoordinator({
    // Throw-on-use sentinel: an attach reserves its owner and spawns; it never plans a launch.
    prepare: async () => { prepareAttempts += 1; throw new Error('apiAttachSession must not prepare a launch plan'); },
    allocateGeneration: (request) => runtime.allocateGeneration(request),
  });

  const deps = {
    crypto: { randomUUID: () => 'tab' }, path, process: { env: {} },
    serverConfig: { HOME: '/home' }, PORT: 4000, MEMDA_PORT: 4001,
    PROJECT_ENTRY_RE: /^[a-zA-Z0-9._-]+$/,
    _prependMemdaBinToSessionPath: () => { calls.push('prepend'); }, sanitizeInheritedAgentEnv: () => { calls.push('sanitize'); }, resolveAgentCliCommand: () => 'claude',
    sanitizeAnthropicAuth: () => {}, _executionLocalityEnv: () => ({}), buildTelemetryEnv: () => ({}), buildClaudeRendererLaunchEnv: () => ({}), ensureMemdaMcpForAgentSession: () => {},
    fs: { promises: { readdir: async () => { calls.push('readdir'); assert.fail('attach must prepare directory names on the read worker'); } } },
    readClaudeProjectEntries: () => entries,
    claudeLiveTranscriptShouldRestore: () => false, restoreClaudeLiveTranscriptFromBak: () => ({ restored: false }),
    transcriptSource: { statTranscriptSync: () => ({ exists: true }) },
    _mainTranscriptReads: {
      listClaudeProjectDirectoryNames: async () => {
        calls.push('prepareNames');
        if (dirError?.code === 'ENOENT') return [];
        if (dirError) throw Object.assign(new Error('Session preparation is unavailable; retry shortly'), { code: 'READ_POOL_UNAVAILABLE', statusCode: 503 });
        return entries;
      },
      prepareRestoreBackups: async (candidates, opts) => { calls.push('prepareBackups'); assert.equal(opts.requireAvailable, true); return typeof decisions === 'function' ? decisions(candidates) : decisions; },
      statPaths: async (paths, opts) => { calls.push('stat'); assert.equal(opts.requireAvailable, true); return typeof metadata === 'function' ? metadata(paths) : metadata; },
    },
    applyClaudeRestoreBakDecision: async (decision, opts) => { calls.push('apply'); assert.equal(opts.db, 'manifest-db'); return applyResult || { restored: false }; },
    // A bare startup-task write (or a direct owner write) on the attach path is a fixture error: it
    // would leave the attached tab with no ctm_sessions/agent_sessions owner row, which is exactly the
    // regression the atomic-helper test below pins.
    dbModule: {
      getDb: () => 'manifest-db', getSessionTitleNew: () => null,
      addStartupTask: () => { calls.push('addStartupTask'); throw new Error('apiAttachSession must persist through createSessionWithStartupTaskWithRetry'); },
      createSessionWithStartupTask: () => { calls.push('createSessionWithStartupTask'); throw new Error('apiAttachSession must hand the payload to the retrying wrapper'); },
    },
    sessions,
    _codingSessionGenerationRuntime: runtime,
    sessionInputAuthority: { observeProvider: (input) => { calls.push('observeProvider'); observations.push(input); } },
    _sessionHostOwnsLiveHeadless: () => false,
    headlessWorker: { postMessage: (message) => { calls.push('headlessCreate'); headlessMessages.push(message); } },
    _useSessionHostProcessForPty: () => false,
    // The real production scheduler: constructing it has no side effects (it only builds its queue).
    createBoundedFlushScheduler: require('../lib/terminal-output-flush').createBoundedFlushScheduler,
    _perfWrap: (name, handler) => handler,
    createSessionWithStartupTaskWithRetry: (payload) => {
      calls.push('persist');
      createPayloads.push(payload);
      return persistencePromise;
    },
    setupQueueForSession: () => { calls.push('queueSetup'); },
    broadcastSessionList: () => { calls.push('broadcastList'); },
    // The attach tail requires the real native-lead wiring module (the same one server.js requires).
    // Deliberately a narrow literal dispatch, not a general dynamic require: any other specifier is a
    // fixture error, never a silent module load.
    require: (specifier) => {
      if (specifier === './lib/session-create/native-lead-server-wiring') {
        return require('../lib/session-create/native-lead-server-wiring');
      }
      throw new Error(`apiAttachSession fixture: unexpected require(${specifier})`);
    },
    _parseSessionMetaBatchOffThread: async (batch, options) => {
      assert.deepEqual(options, { metadataProfile: 'display' });
      calls.push('title');
      return [{ filePath: batch[0].filePath, parsed: { title: parsedTitle } }];
    },
    _spawnSessionPty: (options) => {
      spawnOptions.push(options); calls.push('spawn'); attempts += 1;
      if (!spawnOk) throw new Error('fixture stops at spawn boundary');
      return {
        pid: pty.pid,
        hostPid: pty.hostPid,
        onStarted: (handler) => { calls.push('onStarted'); pty.starts += 1; pty.onStartedHandler = handler; },
        onData: (handler) => { calls.push('onData'); pty.handlers.onData = handler; },
        onExit: (handler) => { calls.push('onExit'); pty.handlers.onExit = handler; },
      };
    },
    // apiAttachSession now resolves/applies the hub bundle at its
    // own spawn site and stamps the session; the "no hub tree" case is the fixture here.
    resolveSpawnBundleForSession: async () => null,
    applyAgentBundleToSpawn: ({ launchArgs, spawnEnv }) => ({ launchArgs, spawnEnv, applied: false }),
    _stampSpawnAgentBundle: (state) => state,
    treeHex: () => null,
    recordSessionDiagnostic: () => {},
    console: { error: (...args) => diagnostics.push(args) },
  };
  // Extraction: `apiAttachSession` now delegates two cohesive
  // steps to module-scope helpers that live in the same text this harness splices
  // (`prepareAttachClaudeLead`, `resolveAttachTranscript`). Re-host them with the SAME deps object so
  // their `_deps.` reads resolve exactly as the body's do — the fixture keeps driving the real code, so
  // the extraction costs this file no coverage.
  deps.resolveAttachTranscript = restoreMainFunction('resolveAttachTranscript', deps);
  deps.prepareAttachClaudeLead = restoreMainFunction('prepareAttachClaudeLead', deps);
  const run = restoreMainFunction('apiAttachSession', deps);
  async function invoke(payload = { session_id: 'session', cwd: '/work' }) {
    const handlers = {};
    const req = { on(event, fn) { handlers[event] = fn; }, destroy() {} };
    const response = { writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
    run(req, response);
    handlers.data(JSON.stringify(payload));
    await handlers.end();
    return response;
  }
  return {
    invoke, calls, diagnostics, attempts: () => attempts,
    reservations, spawnOptions, sessions, runtime, coordinator,
    prepareAttempts: () => prepareAttempts,
    pty, observations, headlessMessages, createPayloads, persistencePromise,
    persistenceSettled: () => persistenceSettles,
    settlePersistence: (value) => settlePersistenceWrite(value),
  };
}

test('main attach unavailable preparation returns retryable503 before spawn while genuine missing history remains404', async () => {
  const ineligible = (rows) => rows.map((r) => ({ ...r, eligible: false }));
  for (const options of [
    { decisions: null },
    { decisions: ineligible, metadata: null },
    { decisions: ineligible, metadata: (paths) => new Map(paths.map((p) => [p, { exists: false, state: 'error' }])) },
    { dirError: Object.assign(new Error('access denied'), { code: 'EACCES' }) },
  ]) {
    const h = attachHarness(options);
    const result = await h.invoke();
    assert.equal(result.status, 503, JSON.stringify({ body: result.body, calls: h.calls }));
    assert.equal(h.attempts(), 0, JSON.stringify(result.body));
    assert.equal(h.calls.filter((call) => call === 'prepareNames').length, 1);
    assert.equal(h.calls.includes('readdir'), false);
    assert.deepEqual(h.reservations, [], 'a preparation failure reserves nothing');
  }
  const absent = attachHarness({ decisions: ineligible, metadata: (paths) => new Map(paths.map((p) => [p, { exists: false, state: 'missing' }])) });
  const missing = await absent.invoke();
  assert.equal(missing.status, 404, JSON.stringify({ body: missing.body, calls: absent.calls }));
  assert.equal(missing.body.identityKept, true);
  assert.equal(absent.attempts(), 0);
  const noProjects = attachHarness({ dirError: Object.assign(new Error('missing projects'), { code: 'ENOENT' }),
    decisions: ineligible, metadata: () => new Map() });
  const empty = await noProjects.invoke();
  assert.equal(empty.status, 404, 'worker ENOENT means valid empty preparation, not unavailable');
  assert.equal(empty.body.identityKept, true);
  assert.equal(noProjects.attempts(), 0);
  assert.equal(noProjects.calls.filter((call) => call === 'prepareNames').length, 1);
  assert.equal(noProjects.calls.includes('readdir'), false);
  assert.deepEqual(noProjects.reservations, [], 'an empty project list reserves nothing');
});

test('main attach rejects invalid filename identity before any preparation or mutation', async () => {
  for (const session_id of ['../escape', '/absolute', '..\\escape', '\0bad', [], {}, '.', '..']) {
    const h = attachHarness();
    const response = await h.invoke({ session_id, cwd: '/work' });
    assert.equal(response.status, 400, JSON.stringify(response.body));
    assert.equal(h.attempts(), 0);
    assert.deepEqual(h.calls, [], 'invalid identity cannot scan, request RPC preparation, or mutate backups');
    assert.deepEqual(h.reservations, [], 'invalid identity cannot reserve a durable generation');
  }
});

test('main attach prepares the chosen path title before spawn and never rescans project names or parses on main', async () => {
  const h = attachHarness({
    entries: ['symlink-project', 'ordinary-project'],
    decisions: (rows) => rows.map((r) => ({ ...r, eligible: false })),
    metadata: (paths) => new Map(paths.map((p) => [p, { exists: true, state: 'plain', size: 50, mtimeMs: 1 }])),
  });
  const response = await h.invoke();
  assert.equal(h.attempts(), 1, JSON.stringify({ body: response.body, calls: h.calls }));
  assert.equal(response.status, 500, 'fixture deliberately stops immediately at the proven spawn boundary');
  assert.equal(h.calls.filter((c) => c === 'readdir').length, 0);
  assert.equal(h.calls.filter((c) => c === 'prepareNames').length, 1);
  assert.ok(h.calls.indexOf('title') < h.calls.indexOf('spawn'), 'title preparation finishes before early PTY output can begin');

  // Exactly ONE durable reservation, for the GENERATED tab id (not
  // the resumed session id), taken before the PTY exists, and carried into the spawn env as the
  // validated recipe + generation the production validator accepts.
  assert.deepEqual(h.reservations.map((request) => request.operation), ['reserveCodingSessionGeneration']);
  assert.equal(h.reservations[0].payload.ctmSessionId, 'tab');
  assert.equal(h.reservations[0].payload.minimumGeneration, 0, 'an attach has no caller floor to raise');
  assert.ok(h.calls.indexOf('reserve') < h.calls.indexOf('spawn'), 'the reservation is taken before the process exists');
  assert.equal(h.prepareAttempts(), 0, 'the attach path never plans a launch');
  assert.equal(h.spawnOptions.length, 1);
  const spawn = h.spawnOptions[0];
  // Spread into a fresh array before comparing, so the assertion is about the values only.
  assert.deepEqual([...spawn.args], ['--resume', 'session'], 'the resume argv is unchanged by the generation work');
  assert.equal(spawn.env.CTM_MODEL_PROCESS_GENERATION, '41');
  const validated = modelExecutionRecipeMetadata(JSON.parse(spawn.env[RECIPE_ENV_KEY]), {
    sessionId: 'tab', processGeneration: 41,
  });
  assert.ok(validated.modelExecutionRecipe, 'the spawn env carries a recipe the production validator accepts');
  assert.equal(validated.modelExecutionRecipe.ctmSessionId, 'tab');
  assert.equal(validated.modelExecutionRecipe.processGeneration, 41);
  assert.equal(validated.modelExecutionRecipe.harness, 'claude-code');
  assert.equal(validated.modelExecutionRecipe.providerThreadId, 'session', 'the exact requested provider thread, never an inferred one');
});

test('main attach persists the resumed provider identity through the atomic startup helper and installs both PTY handlers before that write resolves', async () => {
  const h = attachHarness({
    spawnOk: true,
    entries: ['ordinary-project'],
    decisions: (rows) => rows.map((row) => ({ ...row, eligible: false })),
    metadata: (paths) => new Map(paths.map((p) => [p, { exists: true, state: 'plain', size: 50, mtimeMs: 1 }])),
    parsedTitle: 'Worker title',
  });
  const response = await h.invoke({ session_id: 'session', cwd: '/work' });
  assert.equal(response.status, 200, JSON.stringify({ body: response.body, calls: h.calls }));
  assert.deepEqual(response.body, { ok: true, tab_id: 'tab', session_id: 'session' });

  // The whole durable identity travels in ONE payload to the atomic helper: the CTM tab id is the
  // ctm_session_id, and the agent identity is the REAL provider thread this child was started with
  // (`--resume session`) -- never the tab UUID standing in for a provider thread.
  // lib/storage/coding-session-model-store.js's bind() reads its owner row with exactly
  // `WHERE ctm_session_id = ? AND agent_session_id = ?` and then refuses unless that row's provider is
  // 'claude'; writing only the startup task (what this route used to do) left that owner row absent, so
  // an attached session could never publish durable model state.
  assert.equal(h.createPayloads.length, 1, 'the attach hands its identity to the atomic helper exactly once');
  const payload = h.createPayloads[0];
  assert.deepEqual(payload, {
    sessionId: 'tab',
    label: 'Worker title',
    cmd: 'claude',
    args: ['--resume', 'session'],
    cwd: '/work',
    sessionData: {
      agentSessionId: 'session',
      provider: 'claude',
      cwd: '/work',
      title: 'Worker title',
      projectEntry: 'ordinary-project',
      projectPath: '/work',
    },
  });
  assert.notEqual(payload.sessionData.agentSessionId, payload.sessionId, 'the provider thread is never inferred from the CTM tab UUID');
  assert.equal(payload.sessionData.projectEntry, 'ordinary-project', 'the project entry is the directory the transcript was actually found in');
  assert.equal(h.calls.includes('addStartupTask') || h.calls.includes('createSessionWithStartupTask'), false,
    'the route never falls back to a bare startup-task write, which would leave no agent_sessions owner row');

  // No await sits between the spawn and the handler registration: by the time the route has answered,
  // the atomic write is STILL in flight and BOTH PTY handlers are already registered, so early PTY
  // bytes cannot be dropped while the database write is pending (no sleep, no polling).
  assert.equal(h.persistenceSettled(), 0, 'the atomic write has not resolved when the route answers');
  assert.deepEqual([typeof h.pty.handlers.onData, typeof h.pty.handlers.onExit], ['function', 'function']);
  assert.ok(h.calls.indexOf('spawn') < h.calls.indexOf('persist'), 'the identity is handed over only once the process exists');
  assert.ok(h.calls.indexOf('persist') < h.calls.indexOf('onData'), 'persistence is started, not awaited, before onData is installed');
  assert.ok(h.calls.indexOf('persist') < h.calls.indexOf('onExit'), 'persistence is started, not awaited, before onExit is installed');
  assert.deepEqual(h.observations, [{ sessionId: 'tab', status: 'ready' }], 'the provider-observation registration is unchanged');
  assert.deepEqual(h.headlessMessages, [{ type: 'create', sessionId: 'tab', cols: 120, rows: 30, outputEpoch: 'tab' }]);

  // The promise exposed on the live session IS the helper's own promise (the same object, not a second
  // caller-invented one), and its outcome is observable through the session -- the same contract the
  // create path's `session._startupPersistence` gives a caller.
  const session = h.sessions.get('tab');
  assert.ok(session, 'the attached tab is registered under the CTM tab id');
  assert.equal(session._startupPersistence, h.persistencePromise, 'session._startupPersistence is the atomic helper’s own promise');
  h.settlePersistence(true);
  assert.equal(await session._startupPersistence, true, 'the exposed promise reports the helper’s outcome');
  assert.equal(h.persistenceSettled(), 1, 'and it is settled exactly once');
});

test('main attach refuses a failed or malformed reservation, or a recipe the provider cannot build, with 503 and zero spawns', async () => {
  const base = {
    entries: ['ordinary-project'],
    decisions: (rows) => rows.map((r) => ({ ...r, eligible: false })),
    metadata: (paths) => new Map(paths.map((p) => [p, { exists: true, state: 'plain', size: 50, mtimeMs: 1 }])),
  };
  for (const [label, options, diagnostic] of [
    ['a driver-level allocation failure', { allocationError: Object.assign(new Error('owner gone'), { code: 'ECONNRESET' }) }, 'generation-reserve-failed'],
    ['an allocation that is not strictly above the floor', { generation: 0 }, 'generation-invalid'],
    ['an allocation that is not an integer', { generation: '41' }, 'generation-invalid'],
  ]) {
    const h = attachHarness({ ...base, ...options });
    const result = await h.invoke();
    assert.equal(result.status, 503, `${label}: ${JSON.stringify({ body: result.body, calls: h.calls })}`);
    assert.equal(h.attempts(), 0, `${label}: a refused reservation leaves zero processes`);
    assert.deepEqual(h.spawnOptions, [], `${label}: nothing is spawned`);
    assert.equal(h.reservations.length, 1, `${label}: the refusal comes from the durable reservation`);
    assert.ok(
      h.diagnostics.some((row) => row.reason === diagnostic),
      `${label}: typed as the raw runtime reason ${diagnostic}, not a generic catch; saw ${JSON.stringify(h.diagnostics.map((row) => row.reason).filter(Boolean))}`,
    );
  }
  // The provider cannot produce a valid recipe for this exact session/thread: the runtime
  // refuses the attach rather than spawning a process with no owner identity -- with the REAL
  // validator in the path.
  const refusingProvider = {
    modelExecutionRecipeForSpawn: () => null,
    applyModelExecutionRecipeToSpawnEnv: () => { throw new Error('a null recipe must never reach the env writer'); },
  };
  const refused = attachHarness({ ...base, sessionCreateProvider: refusingProvider });
  const response = await refused.invoke();
  assert.equal(response.status, 503, JSON.stringify({ body: response.body, calls: refused.calls }));
  assert.equal(refused.attempts(), 0);
  assert.deepEqual(refused.spawnOptions, []);
  assert.equal(refused.reservations.length, 1);
  assert.ok(
    refused.diagnostics.some((row) => row.reason === 'attach-owner-unavailable'),
    `the refused recipe is attributed to the raw runtime reason attach-owner-unavailable; saw ${JSON.stringify(refused.diagnostics)}`,
  );
});

test('main attach does not launch from an obsolete exists=true observation after eligible backup application fails', async () => {
  const h = attachHarness({
    decisions: (rows) => rows.map((r) => ({ ...r, eligible: true })),
    metadata: (paths) => new Map(paths.map((p) => [p, { exists: true, state: 'plain', size: 10, mtimeMs: 1 }])),
    applyResult: { restored: false, reason: 'copy_failed', stubPath: '/preserved-stub' },
  });
  const result = await h.invoke();
  assert.equal(result.status, 503, JSON.stringify({ body: result.body, calls: h.calls }));
  assert.equal(h.attempts(), 0);
  assert.ok(h.calls.includes('apply'));
  assert.match(JSON.stringify(h.diagnostics), /copy_failed/);
  assert.match(JSON.stringify(h.diagnostics), /preserved-stub/);
});

test('main restore index reports a recoverable preserved stub when prepared apply fails', async () => {
  const ctxStore = makeStore();
  const home = fs.mkdtempSync(path.join(scratch, 'index-apply-failure-'));
  const dir = path.join(home, '.claude', 'projects', 'p');
  fs.mkdirSync(dir, { recursive: true });
  const live = path.join(dir, 's.jsonl');
  const bak = `${live}.bak`;
  const stub = `${live}.stub-preserved`;
  fs.writeFileSync(live, 'metadata-only stub');
  fs.writeFileSync(bak, 'backup conversation');
  const diagnostics = [];
  const run = restoreMainFunction('_prebuildRestoreProjectsIndex', {
    fs, path, serverConfig: { HOME: home, CLAUDE_CONFIG_DIR: '' }, transcriptSource, dbModule: { getDb: () => ctxStore.db },
    _mainTranscriptReads: { prepareRestoreBackups: async (candidates) => candidates.map((c) => ({ ...c, eligible: true })) },
    applyClaudeRestoreBakDecision: async () => { await fs.promises.rename(live, stub); return { restored: false, reason: 'copy_failed', errorCode: 'EIO', stubPath: stub }; },
    resolveClaudeProjectsRoot: require('../lib/resume-cwd').resolveClaudeProjectsRoot,
    console: { log: () => {}, error: (...args) => diagnostics.push(args) },
  });
  const index = await run();
  assert.equal(index.dirs.get('p').has('s.jsonl'), true, 'original name publication is retained');
  assert.equal(fs.readFileSync(stub, 'utf8'), 'metadata-only stub');
  assert.equal(fs.readFileSync(bak, 'utf8'), 'backup conversation');
  assert.match(JSON.stringify(diagnostics), /copy_failed/);
  assert.match(JSON.stringify(diagnostics), /EIO/);
  assert.ok(JSON.stringify(diagnostics).includes(stub));
});

test('current plain-write guard refuses a headerless archive without learning its full decoded length', async () => {
  const zlib = require('node:zlib');
  const logical = path.join(projectsRoot, 'guard-no-decode.jsonl');
  fs.writeFileSync(`${logical}.zst`, zlib.zstdCompressSync(Buffer.from('body\n'.repeat(1000)), {
    params: { [zlib.constants.ZSTD_c_contentSizeFlag]: 0 },
  }));
  await assert.rejects(transcriptSource.requirePlainForWrite(logical, {
    learnSiblingLength: true, decoderFactory: () => { assert.fail('write guard must not fill a headerless frame cache'); },
  }), { code: 'restore_first' });
});
const claudeBody = (tag, turns = 6) => Array.from({ length: turns }, (_, i) => [
  JSON.stringify({ type: 'user', uuid: `${tag}-u${i}`, timestamp: '2026-09-01T10:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: `${tag} question ${i} ${'x'.repeat(80)}` }] } }),
  JSON.stringify({ type: 'assistant', parentUuid: `${tag}-u${i}`, timestamp: '2026-09-01T10:00:01.000Z', message: { role: 'assistant', model: 'claude-test', content: [{ type: 'text', text: `${tag} answer ${i}` }] } }),
].join('\n')).join('\n') + '\n';

function writeAged(file, text, ageDays) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  const t = (NOW - ageDays * DAY) / 1000;
  fs.utimesSync(file, t, t);
}

function archiveOpts(ctxStore, extra = {}) {
  return {
    isPrimary: true, store: ctxStore.store, projectsRoot, dataDir, codexSessionsDir: codexDir, trashRoot,
    minBytes: 0, reserveBytes: 0, ...extra,
  };
}

const restoreOpts = (ctxStore, extra = {}) => ({ isPrimary: true, store: ctxStore.store, dataDir, trashRoot, projectsRoot, ...extra });

// A Claude unit: live, .bak, subagents/x.jsonl, tool-results/y.txt, all 9 days old, discovered from disk, live really imported.
async function seedClaude(ctxStore, n) {
  const project = path.join(projectsRoot, '-p');
  const id = uuid(n);
  const files = {
    live: path.join(project, `${id}.jsonl`),
    bak: path.join(project, `${id}.jsonl.bak`),
    sub: path.join(project, id, 'subagents', 'x.jsonl'),
    tool: path.join(project, id, 'tool-results', 'y.txt'),
  };
  writeAged(files.live, claudeBody(`live${n}`), 9);
  writeAged(files.bak, claudeBody(`bak${n}`, 3), 9);
  writeAged(files.sub, claudeBody(`sub${n}`, 2), 9);
  writeAged(files.tool, `tool output ${n}\n`.repeat(20), 9);
  const imported = ingestJsonlFile(ctxStore.db, { filePath: files.live, provider: 'claude', agentSessionId: id, ctmSessionId: `ctm-${n}` });
  assert.equal(imported.partial, false);
  const subSize = fs.statSync(files.sub).size;
  ctxStore.db.prepare(`INSERT INTO transcript_files (jsonl_path, agent_session_id, ctm_session_id, provider, size, offset, status)
    VALUES (?, ?, ?, 'claude', ?, ?, 'ok')`).run(files.sub, id, `ctm-${n}`, subSize, subSize);
  const found = await archiver.discoverClaudeUnits({ store: ctxStore.store, projectsRoot, dataDir });
  const unit = { ...found.units.find((u) => u.unitId === id), ctmSessionId: `ctm-${n}` };
  return { id, files, unit, sha: Object.fromEntries(Object.entries(files).map(([k, f]) => [k, shaOf(f)])) };
}

// The archiver no longer removes an original, so the "CTM moved it away" world these restores come from
// is now SEEDED directly: the archive is CTM's additive copy (the archiver still writes exactly that), the
// removal is reproduced by lib/session-transcript-trash.js's own mover, and the manifest rows are written by
// hand -- the same shape a database written by the earlier archiver has.
async function seedRemovedWorld(ctxStore, seeded) {
  const archived = await archiver.archiveUnit(seeded.unit, archiveOpts(ctxStore));
  assert.deepEqual(archived.errors, []);
  assert.equal(archived.archived, 4, 'fixture setup: the archiver archived every member in place');
  const unitDir = path.join(path.dirname(seeded.files.live), seeded.id);
  const { trashSessionArtifacts } = require('../lib/session-transcript-trash');
  const moved = await trashSessionArtifacts({
    paths: [seeded.files.live, seeded.files.bak, unitDir],
    roots: [projectsRoot],
    reason: 'archived',
    ctmSessionId: seeded.id,
    isPrimary: true,
    trashRoot,
    now: () => new Date(NOW),
  });
  assert.equal(moved.trashed, 3, 'fixture setup: the legacy trash mover moved the files');
  const trashPathFor = (source) => {
    for (const entry of moved.entries) {
      if (entry.originalPath === source) return entry.trashPath;
      if (source.startsWith(entry.originalPath + path.sep)) return entry.trashPath + source.slice(entry.originalPath.length);
    }
    return '';
  };
  const update = ctxStore.db.prepare("UPDATE source_archive_manifest SET state = 'original_trashed', trash_path = ?, state_changed_at_ms = ? WHERE source_path = ?");
  for (const f of Object.values(seeded.files)) {
    const trashPath = trashPathFor(f);
    assert.ok(trashPath && fs.existsSync(trashPath), `fixture setup: ${f} is in the trash`);
    update.run(trashPath, NOW, f);
  }
  for (const f of Object.values(seeded.files)) assert.equal(fs.existsSync(f), false, 'originals moved to the trash');
}

// The later legacy state: the grace purge unlinked the trash entry, only the archive is left.
async function seedColdWorld(ctxStore, seeded) {
  await seedRemovedWorld(ctxStore, seeded);
  const update = ctxStore.db.prepare("UPDATE source_archive_manifest SET state = 'cold', trash_path = '', state_changed_at_ms = ? WHERE source_path = ?");
  for (const f of Object.values(seeded.files)) {
    fs.rmSync(rowOf(ctxStore.db, f).trash_path, { force: true });
    update.run(NOW, f);
  }
  fs.rmSync(trashRoot, { recursive: true, force: true });
  fs.mkdirSync(trashRoot, { recursive: true });
}

const importedState = (db) => ({
  items: db.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n,
  backfill: db.prepare('SELECT COUNT(*) AS n FROM transcript_byte_backfill_ranges').get().n,
  resets: db.prepare('SELECT COUNT(*) AS n FROM conversation_import_source_stats').get().n,
});

test('an original_trashed unit is renamed back: same inode, sha256 equal, mtime now, rows hot, trash pruned', async () => {
  const ctxStore = makeStore();
  const seeded = await seedClaude(ctxStore, 1);
  await seedRemovedWorld(ctxStore, seeded);
  const before = {};
  for (const [kind, f] of Object.entries(seeded.files)) {
    const row = rowOf(ctxStore.db, f);
    assert.equal(row.state, 'original_trashed');
    before[kind] = fs.statSync(row.trash_path).ino;
  }

  const result = await archiver.restoreUnit(seeded.id, restoreOpts(ctxStore));
  assert.deepEqual(result.failed, []);
  assert.equal(result.skipped, '');
  assert.equal(result.restored.length, 4);
  assert.ok(result.restored.every((r) => r.how === 'trash'), 'original_trashed restores by link-back of the trash entry');
  for (const [kind, f] of Object.entries(seeded.files)) {
    const st = fs.statSync(f);
    assert.equal(st.ino, before[kind], `${kind} is the trash entry's own inode`);
    assert.equal(shaOf(f), seeded.sha[kind]);
    const ageMs = Math.abs(st.mtimeMs - Date.now());
    assert.ok(ageMs < 5000, `${kind} mtime is now`);
    const row = rowOf(ctxStore.db, f);
    assert.equal(row.state, 'hot');
    assert.equal(row.sha256, seeded.sha[kind]);
    assert.ok(row.state_changed_at_ms >= NOW);
  }
  const trashed = fs.readdirSync(trashRoot).flatMap((d) => {
    const m = path.join(trashRoot, d, 'manifest.json');
    return fs.existsSync(m) ? JSON.parse(fs.readFileSync(m, 'utf8')).entries : [];
  });
  assert.deepEqual(trashed, [], 'the trash manifest no longer lists restored entries');
  assert.deepEqual(fs.readdirSync(trashRoot).flatMap((d) => fs.readdirSync(path.join(trashRoot, d))), ['manifest.json'], 'no restored file is left in the trash');
});

test('a cold unit is decoded back; the importer adds 0 items and records no cursor reset or backfill', async () => {
  const ctxStore = makeStore();
  const seeded = await seedClaude(ctxStore, 2);
  await seedColdWorld(ctxStore, seeded);
  for (const f of Object.values(seeded.files)) assert.equal(rowOf(ctxStore.db, f).state, 'cold');
  // The stored identity is stale on purpose: a decoded file is a different inode whatever the filesystem reuses.
  ctxStore.db.prepare("UPDATE transcript_files SET dev = 'old-dev', ino = 'old-ino'").run();
  ctxStore.db.prepare("UPDATE conversation_ingest_cursor_v2 SET source_fingerprint = 'stale'").run();
  const cursorBefore = ctxStore.db.prepare('SELECT source_id, byte_offset, source_size FROM conversation_ingest_cursor_v2').all();
  const stateBefore = importedState(ctxStore.db);

  const lifetimesBefore = ctxStore.db.prepare('SELECT session_id,generation,history_lifetime_id FROM conversation_session_generation_v2 ORDER BY session_id').all();
  assert.ok(lifetimesBefore.length > 0);
  for (const row of lifetimesBefore) assert.match(row.history_lifetime_id, /^[0-9a-f]{32}$/);

  const result = await archiver.restoreUnit({ sourcePath: seeded.files.live }, restoreOpts(ctxStore));
  assert.deepEqual(result.failed, []);
  assert.equal(result.restored.length, 4);
  assert.ok(result.restored.every((r) => r.how === 'archive'), 'cold restores by decoding the archive');
  for (const [kind, f] of Object.entries(seeded.files)) {
    assert.equal(shaOf(f), seeded.sha[kind], `${kind} is byte-identical`);
    const ageMs = Math.abs(fs.statSync(f).mtimeMs - Date.now());
    assert.ok(ageMs < 5000);
    assert.equal(rowOf(ctxStore.db, f).state, 'hot');
  }
  assert.deepEqual(fs.readdirSync(path.dirname(seeded.files.live)).filter((n) => n.includes('restore-tmp')), [], 'no temp file is left');

  // Identity fields follow the new inode, byte offsets do not move.
  const st = fs.statSync(seeded.files.live);
  const file = ctxStore.db.prepare('SELECT dev, ino, size, offset FROM transcript_files WHERE jsonl_path = ?').get(seeded.files.live);
  assert.deepEqual([file.dev, file.ino, file.size], [String(st.dev), String(st.ino), st.size]);
  const cursorAfter = ctxStore.db.prepare('SELECT source_id, byte_offset, source_size, source_fingerprint FROM conversation_ingest_cursor_v2').all();
  assert.deepEqual(cursorAfter.map(({ source_id, byte_offset, source_size }) => ({ source_id, byte_offset, source_size })), cursorBefore);
  assert.equal(cursorAfter[0].source_fingerprint, v2SourceFingerprint('claude', `claude:${seeded.id}`, st));

  const replay = ingestJsonlFile(ctxStore.db, { filePath: seeded.files.live, provider: 'claude', agentSessionId: seeded.id, ctmSessionId: 'ctm-2' });
  assert.equal(replay.resetReason, '', 'no cursor reset');
  assert.equal(replay.conversationV2.result, 'noop');
  assert.equal(replay.bytesRead, 0);
  assert.deepEqual(importedState(ctxStore.db), stateBefore, '0 items added, no backfill range, no reset diagnostic');
  assert.deepEqual(ctxStore.db.prepare('SELECT session_id,generation,history_lifetime_id FROM conversation_session_generation_v2 ORDER BY session_id').all(), lifetimesBefore);
});

test('control: without the restamp a byte-identical restore still resumes, because the anchor guard proves continuity', async () => {
  const ctxStore = makeStore({ restamp: false });
  const seeded = await seedClaude(ctxStore, 3);
  await seedColdWorld(ctxStore, seeded);
  ctxStore.db.prepare("UPDATE transcript_files SET dev = 'old-dev', ino = 'old-ino'").run();
  ctxStore.db.prepare("UPDATE conversation_ingest_cursor_v2 SET source_fingerprint = 'stale'").run();
  const result = await archiver.restoreUnit(seeded.id, restoreOpts(ctxStore));
  assert.deepEqual(result.failed, []);
  const replay = ingestJsonlFile(ctxStore.db, { filePath: seeded.files.live, provider: 'claude', agentSessionId: seeded.id, ctmSessionId: 'ctm-3' });
  assert.equal(replay.resetReason, '');
  assert.equal(replay.bytesRead, 0);
});

test('a corrupt member is reported, the other members are restored, nothing is deleted', async () => {
  const ctxStore = makeStore();
  const seeded = await seedClaude(ctxStore, 4);
  await seedColdWorld(ctxStore, seeded);
  const toolRow = rowOf(ctxStore.db, seeded.files.tool);
  const bytes = fs.readFileSync(toolRow.archive_path);
  bytes[Math.floor(bytes.length / 2)] ^= 0xff;
  fs.writeFileSync(toolRow.archive_path, bytes);
  ctxStore.db.prepare("UPDATE source_archive_manifest SET state = 'corrupt', last_error = 'scrub_archive_verify_failed' WHERE source_path = ?").run(seeded.files.tool);

  const result = await archiver.restoreUnit(seeded.id, restoreOpts(ctxStore));
  assert.deepEqual(result.restored.map((r) => r.path).sort(), [seeded.files.bak, seeded.files.live, seeded.files.sub].sort());
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].path, seeded.files.tool);
  assert.match(result.failed[0].code, /archive_verify_failed|ARCHIVE_VERIFY_FAILED|Decompress|zstd|ERR_/i);
  assert.equal(fs.existsSync(seeded.files.tool), false);
  assert.deepEqual(fs.readdirSync(path.dirname(seeded.files.tool)).filter((n) => n.includes('restore-tmp')), [], 'the failed decode leaves no temp file');
  assert.equal(rowOf(ctxStore.db, seeded.files.tool).state, 'corrupt');
  assert.ok(fs.existsSync(toolRow.archive_path), 'the archive object is kept');
});

test('a file with other bytes already at the path is never overwritten', async () => {
  const ctxStore = makeStore();
  const seeded = await seedClaude(ctxStore, 6);
  await seedRemovedWorld(ctxStore, seeded);
  fs.mkdirSync(path.dirname(seeded.files.live), { recursive: true });
  fs.writeFileSync(seeded.files.live, 'a newer, different transcript\n');
  const result = await archiver.restoreUnit(seeded.id, restoreOpts(ctxStore));
  assert.deepEqual(result.failed, [{ path: seeded.files.live, code: 'target_exists' }]);
  assert.equal(fs.readFileSync(seeded.files.live, 'utf8'), 'a newer, different transcript\n');
  assert.equal(rowOf(ctxStore.db, seeded.files.live).state, 'original_trashed');
  assert.equal(result.restored.length, 3);
});

test('a non-primary instance restores nothing', async () => {
  const ctxStore = makeStore();
  const seeded = await seedClaude(ctxStore, 7);
  await seedRemovedWorld(ctxStore, seeded);
  const result = await archiver.restoreUnit(seeded.id, restoreOpts(ctxStore, { isPrimary: false }));
  assert.equal(result.skipped, 'not_primary');
  assert.deepEqual(result.restored, []);
  for (const f of Object.values(seeded.files)) {
    assert.equal(fs.existsSync(f), false);
    assert.equal(rowOf(ctxStore.db, f).state, 'original_trashed');
  }
});

test("restoreUnit's mtime option: 'recorded' puts the manifest's own source_mtime_ms back, the default stamps now", async () => {
  const ctxStore = makeStore();
  const recorded = await seedClaude(ctxStore, 12);
  await seedColdWorld(ctxStore, recorded);
  const mtimeBefore = Object.fromEntries(Object.entries(recorded.files).map(([kind, f]) => [kind, Number(rowOf(ctxStore.db, f).source_mtime_ms)]));
  for (const ms of Object.values(mtimeBefore)) assert.ok(ms > 0 && ms < NOW - DAY, 'the fixture recorded the provider-side mtime');

  const result = await archiver.restoreUnit({ sourcePath: recorded.files.live }, restoreOpts(ctxStore, { mtime: 'recorded' }));
  assert.deepEqual(result.failed, []);
  assert.equal(result.restored.length, 4);
  for (const [kind, f] of Object.entries(recorded.files)) {
    assert.equal(shaOf(f), recorded.sha[kind], `${kind} is byte-identical`);
    // ±1 ms: the recorded value is put back through a Date, so the seconds/ns round-trip can land a
    // fraction of a millisecond low. What matters is WHICH time it is, not its sub-ms representation.
    const st = fs.statSync(f);
    assert.ok(Math.abs(st.mtimeMs - mtimeBefore[kind]) <= 1, `${kind} is stamped with the recorded mtime (${st.mtimeMs} vs ${mtimeBefore[kind]})`);
    assert.ok(Math.abs(st.mtimeMs - Date.now()) > DAY, `${kind} is NOT stamped now`);
    assert.ok(Math.abs(Number(rowOf(ctxStore.db, f).source_mtime_ms) - mtimeBefore[kind]) <= 1);
  }

  const plain = await seedClaude(ctxStore, 13);
  await seedColdWorld(ctxStore, plain);
  const stampAt = Date.UTC(2031, 0, 2, 3, 4, 5); // injected clock (a fixed instant, not a clock read): the default stamps ctx.now()
  const defaulted = await archiver.restoreUnit(plain.id, restoreOpts(ctxStore, { now: stampAt }));
  assert.deepEqual(defaulted.failed, []);
  for (const f of Object.values(plain.files)) {
    assert.ok(Math.abs(fs.statSync(f).mtimeMs - stampAt) <= 1, 'the default (mtime: now) stamps ctx.now()');
  }
});

test('an unknown unit reports no_manifest_rows instead of throwing', async () => {
  const ctxStore = makeStore();
  const result = await archiver.restoreUnit({ sourcePath: path.join(projectsRoot, '-p', 'nope.jsonl') }, restoreOpts(ctxStore));
  assert.deepEqual(result.failed, [{ path: path.join(projectsRoot, '-p', 'nope.jsonl'), code: 'no_manifest_rows' }]);
});

function hermeticCli() {
  const root = fs.mkdtempSync(path.join(scratch, 'cli-'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return { cacheFile: path.join(root, 'agent-cli-cache.json'), env: { PATH: bin }, extraBinDirs: [], now: 1000 };
}

test('an archived Codex rollout resolves rung restore, restoreUnit brings it back, and the unchanged launch gate passes', async () => {
  const ctxStore = makeStore();
  const id = uuid(70);
  const rollout = path.join(codexDir, '2026', '09', '21', `rollout-2026-09-21T10-00-00-${id}.jsonl`);
  writeAged(rollout, Array.from({ length: 40 }, (_, i) => JSON.stringify({ type: 'event_msg', i, pad: 'y'.repeat(60) })).join('\n') + '\n', 9);
  const sha = shaOf(rollout);
  const size = fs.statSync(rollout).size;
  ctxStore.db.prepare(`INSERT INTO transcript_files (jsonl_path, agent_session_id, ctm_session_id, provider, size, offset, status)
    VALUES (?, ?, 'ctm-70', 'codex', ?, ?, 'ok')`).run(rollout, id, size, size);
  const archived = await archiver.archiveUnit({ unitId: id, provider: 'codex', ctmSessionId: 'ctm-70', members: [{ sourcePath: rollout, memberKind: 'main' }] }, archiveOpts(ctxStore));
  assert.deepEqual(archived.errors, []);
  assert.equal(archived.archived, 1);
  // The archiver only ever READS a rollout -- Codex's own file is still there, byte-identical, and
  // no .zst sibling is written beside it; the archive is CTM's own additive copy under the data dir.
  const archivedRow = rowOf(ctxStore.db, rollout);
  assert.equal(archivedRow.state, 'archived');
  assert.equal(fs.existsSync(rollout), true);
  assert.equal(shaOf(rollout), sha);
  assert.equal(fs.existsSync(`${rollout}.zst`), false, 'no .zst sibling is written beside the provider rollout');
  assert.ok(archivedRow.archive_path.startsWith(path.join(dataDir, 'transcript-archive', 'codex')), archivedRow.archive_path);
  assert.ok(fs.existsSync(archivedRow.archive_path));

  const launch = { agentType: 'codex', resumeId: id, codexRolloutPath: rollout, agentCliOpts: hermeticCli() };
  assert.equal(validateResumeTarget(launch).ok, true, 'the rollout never left, so the launch gate is not even asked to heal');
  // The world below is the legacy one this test is really about -- an archive CTM holds and an original
  // the provider retained away -- seeded directly now that the archiver no longer produces it.
  fs.rmSync(rollout);
  ctxStore.db.prepare("UPDATE source_archive_manifest SET state = 'cold', trash_path = '', state_changed_at_ms = ? WHERE source_path = ?").run(NOW, rollout);
  const failure = validateResumeTarget(launch);
  assert.equal(failure.code, 'missing_codex_rollout');

  const calls = [];
  const enriched = await enrichMissingTranscriptFailure(failure, {
    ctmSessionId: 'ctm-70',
    agentType: 'codex',
    resolveRung: (input) => resolveRungWithHandles(input, { baseDb: ctxStore.db, coreDb: null, trashRoot }),
    restore: async (input) => { calls.push(input); return archiver.restoreUnit(input, restoreOpts(ctxStore)); },
    report: (where, error) => { throw new Error(`unexpected report ${where}: ${error && error.message}`); },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sourcePath, rollout);
  assert.equal(enriched.restored, true);
  assert.equal(shaOf(rollout), sha);
  assert.equal(rowOf(ctxStore.db, rollout).state, 'hot');
  assert.ok(fs.existsSync(archivedRow.archive_path), 'the archive object stays');
  assert.equal(fs.existsSync(`${rollout}.zst`), false, "no .zst sibling is created beside Codex's rollout");

  const after = validateResumeTarget(launch);
  assert.equal(after.ok, true, 'the unchanged launch gate passes once the plain rollout is back');
  assert.equal(after.rolloutPath, rollout);
});

test('a restore that puts nothing back leaves the missing-file card with the reason, and does not claim success', async () => {
  const failure = { ok: false, code: 'missing_claude_transcript', resumeId: uuid(9), storedPath: '/x/a.jsonl', message: 'gone' };
  const enrich = (result) => enrichMissingTranscriptFailure(failure, {
    ctmSessionId: 'c', agentType: 'claude', report: () => {},
    resolveRung: async () => ({ rung: 'restore', coverage: null, offerStoreFirst: false }),
    restore: async () => result,
  });
  const notPrimary = await enrich({ restored: [], plain: [], failed: [], skipped: 'not_primary' });
  assert.equal(notPrimary.restored, false);
  assert.equal(notPrimary.preflight.restoreError, 'not_primary');
  const failed = await enrich({ restored: [], plain: [], failed: [{ path: '/x/a.jsonl', code: 'archive_missing' }], skipped: '' });
  assert.equal(failed.restored, false);
  assert.equal(failed.preflight.restoreError, 'archive_missing');
  const partial = await enrich({ restored: [{ path: '/x/a.jsonl', how: 'archive' }], plain: [], failed: [{ path: '/x/b.txt', code: 'archive_missing' }], skipped: '' });
  assert.equal(partial.restored, true, 'the transcript itself is back even though a sidecar failed');
});

// ---- the four .bak-copy sites ------------------------------------------------------------------

const TURN = `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello from the backup' } })}\n`;
const manifestRow = (live, state) => ({
  source_path: live, provider: 'claude', member_kind: 'main', unit_id: 'u', ctm_session_id: '', state, size_bytes: 1, sha256: '',
  source_mtime_ms: 1, source_dev: '1', source_ino: '1', pin_path: '', archive_path: '', archive_bytes: 0, archive_sha256: '',
  frames_json: '[]', trash_path: '', last_verified_at_ms: 0, state_changed_at_ms: 1, last_error: '',
});

for (const [state, copies] of [
  [null, true], ['hot', true], ['planned', true],
  ['archived', false], ['original_trashed', false], ['cold', false], ['corrupt', false],
]) {
  test(`.bak copy sites: manifest state ${state === null ? 'none' : state} ${copies ? 'still copies' : 'does not copy'}`, async () => {
    const ctxStore = makeStore();
    transcriptSource.setDefaultManifestSource({ db: () => ctxStore.db });
    const dir = path.join(projectsRoot, '-q');
    const live = path.join(dir, `${uuid(80)}.jsonl`);
    const bak = `${live}.bak`;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(bak, TURN);
    if (state) manifest.applyArchiveRows(ctxStore.db, { upserts: [manifestRow(live, state)], deletes: [] });

    // The decision and the synchronous copy
    assert.equal(claudeLiveTranscriptShouldRestore(live, bak), copies);
    const sync = restoreClaudeLiveTranscriptFromBak(live, bak);
    assert.equal(sync.restored, copies);
    if (!copies) assert.equal(sync.reason, 'manifest_owned');
    assert.equal(fs.existsSync(live), copies);
    if (copies) fs.unlinkSync(live);

    // The asynchronous copy in front of a launch
    const launchCopy = await transcriptSource.copyBakToMissingLive(bak);
    assert.equal(launchCopy.copied, copies);
    assert.equal(fs.existsSync(live), copies);
    if (!copies) assert.equal(launchCopy.reason, 'manifest_owned');
    transcriptSource.setDefaultManifestSource({});
  });
}

test('seedBakCursorFromBase skips a path restored in the last 24 h, and only that', () => {
  const { seedBakCursorFromBase } = require('../lib/transcript-source-identity');
  const ctxStore = makeStore();
  const live = path.join(projectsRoot, '-r', `${uuid(90)}.jsonl`);
  const call = (now) => {
    let seeded = false;
    // A rotation this path would otherwise seed from: the recorded identity differs from the file on disk.
    ctxStore.db.prepare(`INSERT OR REPLACE INTO transcript_files (jsonl_path, agent_session_id, provider, dev, ino, size, offset, status)
      VALUES (?, ?, 'claude', '1', '1', 10, 10, 'ok')`).run(live, uuid(90));
    seedBakCursorFromBase(ctxStore.db, {
      provider: 'claude', sourceId: `claude:${uuid(90)}`, filePath: live, stat: { dev: 2, ino: 2, size: 10 }, now,
      fingerprintFor: (id, st) => `${id}/${st.dev}/${st.ino}`,
      getCursor: (_db, { sourceId }) => (sourceId.endsWith(':bak') ? null : { sourceFingerprint: `claude:${uuid(90)}/1/1`, byteOffset: 10, parserVersion: 1 }),
      commit: () => { seeded = true; },
    });
    return seeded;
  };
  assert.equal(call(NOW), true, 'no manifest row: rotation seeding runs as before');
  manifest.applyArchiveRows(ctxStore.db, { upserts: [{ ...manifestRow(live, 'hot'), state_changed_at_ms: NOW - DAY / 2 }], deletes: [] });
  assert.equal(call(NOW), false, 'hot for less than 24 h: skipped');
  assert.equal(call(NOW + 2 * DAY), true, 'hot for more than 24 h: seeds again');
});

// ---- hot rows after the restore window ------------------------------------------------------------

test('hot rows: untouched inside 24 h, removed after, and then archivable again; one shared window constant', async () => {
  assert.equal(archiver.RESTORED_GRACE_MS, require('../lib/transcript-source-identity').RESTORED_GRACE_MS);
  const ctxStore = makeStore();
  const seeded = await seedClaude(ctxStore, 11);
  await seedColdWorld(ctxStore, seeded);
  const restored = await archiver.restoreUnit(seeded.id, restoreOpts(ctxStore));
  assert.deepEqual(restored.failed, []);
  for (const f of Object.values(seeded.files)) assert.equal(rowOf(ctxStore.db, f).state, 'hot');

  const cycle = (now) => archiver.runArchiveCycle(archiveOpts(ctxStore, { now, maxUnits: 5, scanLimit: 100 }));
  const young = await cycle(Date.now() + DAY / 2);
  assert.equal(young.archived, 0);
  for (const f of Object.values(seeded.files)) assert.equal(rowOf(ctxStore.db, f).state, 'hot');

  const old = await cycle(Date.now() + 2 * DAY);
  assert.equal(old.archived, 0, 'the restored files are not idle yet');
  for (const f of Object.values(seeded.files)) assert.equal(rowOf(ctxStore.db, f), undefined, 'a hot row past the window is removed');

  const again = await cycle(Date.now() + 20 * DAY);
  assert.deepEqual(again.errors, []);
  assert.equal(again.archived, 4);
  for (const f of Object.values(seeded.files)) assert.equal(rowOf(ctxStore.db, f).state, 'archived');
});

test('hot Codex rows are removed after the window and the rollout is archived again when idle', async () => {
  const ctxStore = makeStore();
  const id = uuid(71);
  const rollout = path.join(codexDir, '2026', '09', '22', `rollout-2026-09-22T10-00-00-${id}.jsonl`);
  writeAged(rollout, Array.from({ length: 40 }, (_, i) => JSON.stringify({ i, pad: 'z'.repeat(60) })).join('\n') + '\n', 9);
  const size = fs.statSync(rollout).size;
  ctxStore.db.prepare(`INSERT INTO transcript_files (jsonl_path, agent_session_id, ctm_session_id, provider, size, offset, status)
    VALUES (?, ?, 'ctm-71', 'codex', ?, ?, 'ok')`).run(rollout, id, size, size);
  const unit = { unitId: id, provider: 'codex', ctmSessionId: 'ctm-71', members: [{ sourcePath: rollout, memberKind: 'main' }] };
  await archiver.archiveUnit(unit, archiveOpts(ctxStore));
  // archiveUnit no longer moves the rollout, so the world this restore is about -- CTM holds an
  // archive for a rollout the provider kept away -- is seeded directly (a restored file is stamped `now`,
  // which is what puts it inside the grace window below).
  fs.rmSync(rollout);
  ctxStore.db.prepare("UPDATE source_archive_manifest SET state = 'cold', trash_path = '', state_changed_at_ms = ? WHERE source_path = ?").run(NOW, rollout);
  const restored = await archiver.restoreUnit(unit, restoreOpts(ctxStore));
  assert.deepEqual(restored.failed, []);
  assert.equal(restored.restored.length, 1);
  assert.equal(rowOf(ctxStore.db, rollout).state, 'hot');
  await archiver.runArchiveCycle(archiveOpts(ctxStore, { now: Date.now() + 2 * DAY, maxUnits: 5, scanLimit: 100 }));
  assert.equal(rowOf(ctxStore.db, rollout), undefined);
  const later = await archiver.runArchiveCycle(archiveOpts(ctxStore, { now: Date.now() + 20 * DAY, maxUnits: 5, scanLimit: 100 }));
  assert.equal(later.archived, 1);
  assert.equal(rowOf(ctxStore.db, rollout).state, 'archived');
  assert.equal(fs.existsSync(rollout), true, 'the rollout is re-archived in place, never moved');
});
