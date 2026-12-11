'use strict';

// On the ATTACH path, the review filed a gap:
// `POST /api/sessions/attach` spawns `claude --resume <thread>`
// itself, outside the launch plan, so the two things the plan's own trust step does for every Claude
// LEAD have to happen at THIS spawn site too:
//
//   `<dataDir>/worker-reports` is created and pre-trusted, and the lead's argv carries it as
//        `--add-dir` (the one folder a CTM lead reads that is not one of its working directories)
//   The config file the LAUNCH env names is seeded with the one-time
//        `hasSeenAutoModeOutsideReadPrompt: true`
//
//   a lead attach spawns with `--add-dir <dataDir>/worker-reports`, and the directory exists —
//           and is already trusted — by the time the PTY is created
//   a WORKER attach spawns today's argv byte for byte, creates no directory and writes no config
//   `CTM_LEAD_REPORTS_ADD_DIR=0` restores today's argv for a lead
//   the same attach writes `hasSeenAutoModeOutsideReadPrompt: true` into the LAUNCH env's
//           config, in the same file as the trust row
//   neither step can fail or block the attach, and a refused folder-trust write suppresses the
//           seed exactly as it does on the plan path
//
// Method: the moved body (`lib/api/session-attach.js`) is re-hosted exactly the way
// `tests-integration/transcript-restore.test.js` does it (`_deps.` stripped, `new Function` over the
// fixture's deps), driven through a fake req/res, with the REAL `ensureLeadReportsTrusted`,
// `ensureClaudeGlobalFlags` and `applyAgentBundleToSpawn` injected — no mocked behaviour. The two
// module-scope helpers the body delegates to (`prepareAttachClaudeLead` and
// `resolveAttachTranscript` for the `.bak` restore) are re-hosted from the same text with the same deps
// object, so the fixture drives the real code rather than a stub. The fixture's PTY spawn throws (the
// "spawn boundary"), so every case asserts what the spawn was handed.
//
// Test hygiene: every case runs against throwaway directories and passes `env`/`homeDir` explicitly, so
// nothing here can reach the real `~/.claude.json` (lib/claude-folder-trust.js also refuses a launch
// under test that resolves to it). No test spawns a process; the flag case sets and restores
// `process.env` inside the test body, never at module top level.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ensureLeadReportsTrusted } = require('../lib/agent-bundle/spawn');
const { ensureClaudeGlobalFlags, OUTSIDE_READ_SEEN_KEY } = require('../lib/claude-folder-trust');

const roots = [];
function makeRoot(prefix = 'ctm-attach-lead-reports-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}
test.after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

/* ------------------------------------------------------------------------------------------------
 * The re-hosting transform, byte for byte the one tests-integration/transcript-restore.test.js uses:
 * the moved body may reference server.js bindings ONLY as `_deps.<name>`.
 * ---------------------------------------------------------------------------------------------- */

const movedAttachSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8')
  .replace(/\b_deps\./g, '')
  .replace(/\nmodule\.exports = [\s\S]*$/, '')
  .replace(/require\('\.\.\//g, "require('./lib/");

function restoreAttach(deps) {
  const { extractFunctionSource } = require('./helpers/source-slice');
  const body = extractFunctionSource(`${movedAttachSource}\n`, 'apiAttachSession').text;
  assert.equal(typeof body, 'string', 'the moved body is in the file');
  return new Function(...Object.keys(deps), `${body}\nreturn apiAttachSession;`)(...Object.values(deps));
}

/**
 * Re-host ONE module-scope helper out of the same spliced text, with the same deps object — the way
 * tests-integration/transcript-restore.test.js re-hosts `apiAttachSession`. `apiAttachSession` delegates
 * two cohesive steps to such helpers (`prepareAttachClaudeLead`, `resolveAttachTranscript`), so a fixture
 * that drives the real code must wire them the same way production's `configure()` does.
 */
function hostHelper(name, deps) {
  const { extractFunctionSource } = require('./helpers/source-slice');
  const body = extractFunctionSource(`${movedAttachSource}\n`, name).text;
  assert.equal(typeof body, 'string', `the ${name} helper is in the file`);
  return new Function(...Object.keys(deps), `${body}\nreturn ${name};`)(...Object.values(deps));
}

/* ------------------------------------------------------------------------------------------------
 * The attach fixture: the minimum a lead attach needs to reach its spawn.
 * ---------------------------------------------------------------------------------------------- */

/**
 * Run one attach and report what the spawn was handed.
 *
 * @param {{box: {home: string, configDir: string, dataDir: string}, role?: 'worker'|'',
 *   spawnEnv?: object, omitPrepDeps?: boolean, thrownBy?: {trust?: Error, seed?: Error},
 *   workerRow?: ?object}} o
 */
async function attachRun({ box, role = '', spawnEnv, omitPrepDeps = false, thrownBy = {}, workerRow = null } = {}) {
  const spawns = [];
  const diagnostics = [];
  const configPath = path.join(box.configDir, '.claude.json');
  const reportsDir = path.resolve(box.dataDir, 'worker-reports');
  const thread = 'attached-thread';
  const launchEnv = spawnEnv || { HOME: box.home, CLAUDE_CONFIG_DIR: box.configDir };

  // What the box looked like AT THE MOMENT the PTY was created — the ordering evidence.
  let atSpawn = null;

  const deps = {
    crypto: { randomUUID: () => 'tab-1' },
    path,
    serverConfig: { HOME: box.home },
    PORT: 4000,
    MEMDA_PORT: 4001,
    PROJECT_ENTRY_RE: /^[a-zA-Z0-9._-]+$/,
    _prependMemdaBinToSessionPath: () => {},
    sanitizeInheritedAgentEnv: () => {},
    resolveAgentCliCommand: () => 'claude',
    sanitizeAnthropicAuth: () => {},
    _executionLocalityEnv: () => ({}),
    buildTelemetryEnv: () => ({}),
    buildClaudeRendererLaunchEnv: () => ({}),
    ensureMemdaMcpForAgentSession: () => {},
    _mainTranscriptReads: {
      listClaudeProjectDirectoryNames: async () => ['project'],
      prepareRestoreBackups: async (candidates) => candidates.map((c) => ({
        reason: 'ok', eligible: false, livePath: c.livePath, bakPath: c.bakPath,
      })),
      statPaths: async (paths) => new Map(paths.map((p) => [p, { exists: true, state: 'file' }])),
    },
    applyClaudeRestoreBakDecision: async () => { throw new Error('an ineligible candidate is never applied'); },
    _codingSessionGenerationRuntime: {
      prepareAttachedLaunch: async () => ({ ok: true, env: launchEnv, owner: {}, generation: 1 }),
      revalidateReservation: (reservation) => reservation,
    },
    dbModule: {
      getDb: () => 'fixture-db',
      getSessionTitleNew: () => ({ title: 'Attached title' }),
      getSessionIdentity: () => (role === 'worker' ? { ctm_session_id: 'ctm-worker-1' } : { ctm_session_id: 'ctm-lead-1' }),
      getWorkerSession: () => workerRow,
      getSessionLeadModel: () => null,
      getSessionLeadEffort: () => null,
    },
    resolveSpawnBundleForSession: async () => null,
    applyAgentBundleToSpawn: require('../lib/agent-bundle/spawn').applyAgentBundleToSpawn,
    applyLaunchModelPin: require('../lib/launch-model-override').applyLaunchModelPin,
    applyLaunchEffortOverride: require('../lib/launch-model-override').applyLaunchEffortOverride,
    recordSessionDiagnostic: (sessionId, event, details) => diagnostics.push({ sessionId, event, details }),
    _spawnSessionPty: (options) => {
      spawns.push(options);
      atSpawn = {
        args: options.args.slice(),
        reportsDirExists: fs.existsSync(reportsDir),
        config: fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : null,
      };
      throw new Error('fixture stops at the spawn boundary');
    },
    // The three deps the attach path's `prepareAttachClaudeLead` helper reads,
    // as production's `configure()` wires them. A case that needs the "not wired" shape (a re-hosting
    // fixture with none of the three) passes `omitPrepDeps`.
    ...(omitPrepDeps ? {} : {
      getDataDir: () => box.dataDir,
      ensureLeadReportsTrusted: (options) => {
        if (thrownBy.trust) throw thrownBy.trust;
        return ensureLeadReportsTrusted(options);
      },
      ensureClaudeGlobalFlags: (options) => {
        if (thrownBy.seed) throw thrownBy.seed;
        return ensureClaudeGlobalFlags(options);
      },
    }),
  };
  // A later extraction: the body calls two module-scope helpers instead of inlining their steps. Both
  // are re-hosted from the same spliced text with this deps object (production wires them through
  // `configure()`); `prepareAttachClaudeLead` is the one the `omitPrepDeps` case leaves unwired, which
  // is exactly the body's guarded fallback.
  deps.resolveAttachTranscript = hostHelper('resolveAttachTranscript', deps);
  if (!omitPrepDeps) deps.prepareAttachClaudeLead = hostHelper('prepareAttachClaudeLead', deps);

  const run = restoreAttach(deps);
  const handlers = {};
  const res = { writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
  run({ on: (event, fn) => { handlers[event] = fn; }, destroy() {} }, res);
  handlers.data(JSON.stringify({ session_id: thread, cwd: box.home }));
  await handlers.end();

  return { res, spawns, diagnostics, atSpawn, reportsDir, configPath, readConfig: () => (fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : null) };
}

function box() {
  return {
    home: makeRoot('ctm-attach-lead-home-'),
    configDir: path.join(makeRoot('ctm-attach-lead-conf-'), 'claude-config'),
    dataDir: path.join(makeRoot('ctm-attach-lead-data-'), 'data'),
  };
}

/** An argv with every `--plugin-dir <dir>` pair removed (a box may or may not carry one). */
function withoutPluginDir(args) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--plugin-dir') { i += 1; continue; }
    out.push(args[i]);
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * The lead: directory created, trusted, on the argv; config seeded.
 * ---------------------------------------------------------------------------------------------- */

test('a lead attach spawns with --add-dir <dataDir>/worker-reports and seeds the key', async () => {
  const b = box();
  const run = await attachRun({ box: b });

  assert.equal(run.spawns.length, 1, `the attach reached its spawn: ${JSON.stringify(run.res)}`);
  assert.deepEqual(withoutPluginDir(run.spawns[0].args), ['--add-dir', run.reportsDir, '--resume', 'attached-thread'],
    'the report directory rides the argv in front of the first option token');
  assert.equal(run.spawns[0].cwd, b.home, 'the cwd is untouched');
  assert.equal(run.spawns[0].env.HOME, b.home, 'the spawn env is the LAUNCH env (so CLAUDE_CONFIG_DIR reaches the CLI)');
  assert.equal(run.spawns[0].env.CLAUDE_CONFIG_DIR, b.configDir);

  // ORDERING: both writes are already on disk when the PTY is created.
  assert.equal(run.atSpawn.reportsDirExists, true, 'the directory exists by the time the spawn happens');
  assert.equal(run.atSpawn.config.projects[run.reportsDir].hasTrustDialogAccepted, true,
    'and its trust row is written in the same call the plan uses');
  assert.equal(run.atSpawn.config[OUTSIDE_READ_SEEN_KEY], true,
    'the one-time outside-read question is pre-answered in the LAUNCH env config');
  assert.equal(fs.existsSync(path.join(b.home, '.claude.json')), false, '$HOME is not the target');
  assert.equal(run.readConfig().permissions, undefined, 'no permissions member is ever written');

  const events = run.diagnostics.map((d) => d.event);
  assert.equal(events.includes('lead-reports-trust-failed'), false, `no failure diagnostic: ${JSON.stringify(run.diagnostics)}`);
  for (const diagnostic of run.diagnostics) assert.equal(diagnostic.sessionId, 'tab-1', 'diagnostics are recorded against the new tab');
});

/* ------------------------------------------------------------------------------------------------
 * A worker attach is byte-identical to today, and touches nothing.
 * ---------------------------------------------------------------------------------------------- */

test('a worker attach keeps today\'s argv and gets no report directory', async () => {
  const b = box();
  const run = await attachRun({ box: b, role: 'worker', workerRow: { id: 'ctm-worker-1', ctm_session_id: 'ctm-worker-1' } });

  assert.equal(run.spawns.length, 1, JSON.stringify(run.res));
  assert.deepEqual(withoutPluginDir(run.spawns[0].args), ['--resume', 'attached-thread'],
    'a worker writes its report; it never reads its peers\', so it gets no report directory');
  assert.equal(fs.existsSync(run.reportsDir), false, 'and none is created for it');
  // The seed is NOT role-gated, on the plan path either (lib/launch-plan-worker.js#runClaudeTrustStep
  // seeds every Claude launch): a worker attach pre-answers the one-time question like everything else
  // CTM launches, and writes nothing else — no trust rows, no permissions member.
  const config = run.readConfig();
  assert.equal(config ? config[OUTSIDE_READ_SEEN_KEY] : undefined, true, `seed-only config: ${JSON.stringify(config)}`);
  assert.equal(config.projects, undefined, 'no directory trust rows are written for a worker');
  assert.equal(config.permissions, undefined);
});

/* ------------------------------------------------------------------------------------------------
 * The flag, read from the LAUNCH env for the directory and from the process for the transform.
 * ---------------------------------------------------------------------------------------------- */

test('CTM_LEAD_REPORTS_ADD_DIR=0 restores today\'s argv for a lead attach', async () => {
  const b = box();
  const saved = process.env.CTM_LEAD_REPORTS_ADD_DIR;
  process.env.CTM_LEAD_REPORTS_ADD_DIR = '0';
  try {
    const run = await attachRun({ box: b, spawnEnv: { HOME: b.home, CLAUDE_CONFIG_DIR: b.configDir, CTM_LEAD_REPORTS_ADD_DIR: '0' } });
    assert.deepEqual(withoutPluginDir(run.spawns[0].args), ['--resume', 'attached-thread']);
    assert.equal(fs.existsSync(run.reportsDir), false);
  } finally {
    if (saved === undefined) delete process.env.CTM_LEAD_REPORTS_ADD_DIR; else process.env.CTM_LEAD_REPORTS_ADD_DIR = saved;
  }
});

/* ------------------------------------------------------------------------------------------------
 * Failure and refusal never block the attach.
 * ---------------------------------------------------------------------------------------------- */

test('a throwing trust or seed never blocks the spawn', async () => {
  for (const thrownBy of [{ trust: new Error('trust exploded') }, { seed: new Error('seed exploded') }]) {
    const b = box();
    const run = await attachRun({ box: b, thrownBy });
    assert.equal(run.spawns.length, 1, `the spawn still happened for ${JSON.stringify(Object.keys(thrownBy))}`);
    assert.ok(run.diagnostics.some((d) => d.event === 'lead-reports-trust-failed' || d.event === 'lead-outside-read-seed-failed'),
      `the failure is REPORTed, never swallowed: ${JSON.stringify(run.diagnostics)}`);
  }
});

test('CTM_CLAUDE_FOLDER_TRUST=0 suppresses both writes, and the spawn still happens', async () => {
  const b = box();
  const run = await attachRun({ box: b, spawnEnv: { HOME: b.home, CLAUDE_CONFIG_DIR: b.configDir, CTM_CLAUDE_FOLDER_TRUST: '0' } });

  assert.equal(run.spawns.length, 1, 'the attach still spawns');
  assert.equal(fs.existsSync(run.reportsDir), true, 'the directory is still created for the argv');
  assert.equal(fs.existsSync(run.configPath), false, 'a disabled trust step writes nothing — and neither does the seed');
});

/* ------------------------------------------------------------------------------------------------
 * The re-hosting contract: a deps object WITHOUT the prep names still runs the body — the body
 * guards `prepareAttachClaudeLead` with `typeof`, so an unwired prep step keeps today's argv instead of
 * throwing (this is the shape a harness that extracts only the body gets).
 * ---------------------------------------------------------------------------------------------- */

test('an unwired prep dep still spawns, with today\'s argv (the re-hosting fallback)', async () => {
  const b = box();
  const run = await attachRun({ box: b, omitPrepDeps: true });
  assert.equal(run.spawns.length, 1, `the body never throws on an unwired prep dep: ${JSON.stringify(run.res)}`);
  assert.deepEqual(withoutPluginDir(run.spawns[0].args), ['--resume', 'attached-thread']);
  assert.equal(fs.existsSync(run.reportsDir), false);
});

/* ================================================================================================
 * The FRESH-CREATE lead-model rung. A fresh Claude LEAD create — not a restore, not a delegated worker, not a
 * routed lead, not a non-Claude agent — launches on an EXPLICIT model source instead of on whatever the
 * Claude CLI's mutable global `settings.json` `model` happens to hold: the create pick
 * (`msg.model_id`, rung b) first, else the box's OWNER default (`claude_lead_default_model`, rung c).
 * The caller's own rungs (a `--model`/`-m` already in argv, or a non-blank ANTHROPIC_MODEL in the
 * launch env) are `applyLaunchModelPin`'s refusals (rung a) and are left byte for byte.
 *
 * WHY THIS FILE (and not tests-integration/coding-agent-models.test.js, the natural home for these
 * cases): that file is FROZEN at 9588 lines in lint/file-size-freeze.json (a frozen file may only lose
 * lines), so its `spawnArgvFor` harness cannot be extended. When file-size-lint refuses growth of that
 * test file, the tests go in tests/session-attach-lead-reports.test.js instead, which is
 * NOT frozen. The harness below is a local copy of that file's `spawnArgvFor` shape, extended so the
 * stub `dbModule` can answer `getSetting` and capture `insertLeadModelPinIfAbsent` calls.
 *
 * Hermeticity: the harness drives the REAL `createProviderSession` — through the PTY spawn and on to its
 * return — with a fake PTY object (`_spawnSessionPty` returns it instead of spawning; `spawnThrows`
 * restores the "spawn failed" shape), a controllable `createSessionWithStartupTaskWithRetry` promise and
 * the session registry the code registers the live session in. The argv the PTY was handed is observable
 * with no server machinery, no child process and no write anywhere on disk. The report directory the argv
 * carries is a pure `path.resolve(<data dir>, 'worker-reports')` — `leadReportsDir` only STRING-BUILDS
 * it; the dir is created by the launch plan's own trust step, which this path never calls — so nothing
 * here touches `~/.memda/data` (and every model id below is made up).
 * ============================================================================================== */

const providerProcess = require('../lib/session-create/provider-process');

// The report directory a Claude LEAD's argv carries (lib/agent-bundle/spawn.js#leadReportsDir is
// pure — it inserts the pair but never creates or trusts the directory, which is the launch plan's step).
const reportAddDir = ['--add-dir', path.resolve(require('../lib/data-dir').getDataDir(), 'worker-reports')];

/**
 * Drive one `createProviderSession` and report what the PTY spawn was handed, what pin writes landed and
 * what diagnostics were recorded. Mirrors tests-integration/coding-agent-models.test.js#spawnArgvFor,
 * with a `dbModule` that can also answer `getSetting` (the owner default) and an
 * `insertLeadModelPinIfAbsent` capture stub.
 *
 * The code now REGISTERS the live session and runs on to its return, so the lead-model
 * pin write is DEFERRED — it fires only after the session's `_startupPersistence` (the
 * ctm_sessions/agent_sessions commit) resolves. `flush()` is how a case drives that: it settles the
 * injected persistence promise (`reject:` for the failure path) and then drains the microtask queue the
 * deferred write waits on. `spawnThrows` reproduces the failed-spawn shape (no session is ever
 * registered), where the deferred write must REPORT instead of writing.
 *
 * @param {{msg?: object, args?: string[], createAgentType?: string, env?: object, leadRoute?: ?object,
 *   storedDefault?: (object|string|null), readThrows?: ?Error, noReader?: boolean, detach?: boolean,
 *   writeThrows?: ?Error, id?: string, modelProcessGeneration?: number, snapshotDefault?: object,
 *   spawnThrows?: boolean}} [options]
 */
function freshCreateArgv(options = {}) {
  const {
    msg = {}, args = ['--resume', 'fresh-thread'], createAgentType = 'claude', env = {}, leadRoute = null,
    storedDefault = null, readThrows = null, noReader = false, detach = true, writeThrows = null,
    id = 'tab-1', modelProcessGeneration = 42, snapshotDefault, spawnThrows = false,
  } = options;
  const spawned = [];
  const diagnostics = [];
  const pinWrites = [];
  const getSettingKeys = [];
  // The live session registry the real createProviderSession registers into (:728, before it returns);
  // the deferred pin write looks the session up here to reach its `_startupPersistence`.
  const sessionRegistry = new Map();
  // The commit of the ctm_sessions/agent_sessions row (the pin's FK parent). The test owns when it
  // settles, so it can prove the write waits for it — and what happens when it rejects.
  let settlePersistence;
  const persistence = new Promise((resolve, reject) => { settlePersistence = { resolve, reject }; });
  providerProcess.configure(() => ({
    sessionInputAuthority: { observeProvider: () => {} },
    sessionRegistry,
    crypto: { randomUUID: () => 'epoch-1' },
    serverConfig: {},
    headlessWorker: { postMessage: () => {} },
    sessionHostManager: {},
    _useSessionHostProcessForPty: () => false,
    _perfTracker: { runSyncProbed: (_name, fn) => fn() },
    _spawnSessionPty: (spawn) => {
      spawned.push(spawn);
      if (spawnThrows) throw new Error('spawn observed');
      return { pid: 4242 };
    },
    recordSessionDiagnostic: (diagId, event, detail) => diagnostics.push({ id: diagId, event, detail }),
    normalizeAgentType: (v) => v,
    _providerIdFromCmd: () => 'claude',
    resolveResumeGeneration: (generation) => (Number.isInteger(generation) ? generation : 1),
    _wsSend: () => {},
    // Production wires the control-snapshot reader (server/init/10.js); `snapshotDefault` opts a case into it.
    ...(snapshotDefault !== undefined ? { getLeadDefaultSetting: (key, fallback) => (key === 'claude_lead_default_model' ? snapshotDefault : fallback) } : {}),
    // Production shape (server/init/10.js): ONE object; the writer always stores agent 'claude'.
    insertLeadModelPinIfAbsent: ({ ctmSessionId, model, source, processGeneration }) => {
      pinWrites.push({ ctmSessionId, agent: 'claude', model, opts: { source, processGeneration } });
      if (writeThrows) throw writeThrows;
    },
    // Production wires the DB-owner deferral (server/parts/05-db-owner.js#_detachOwnerMutation: it
    // CALLS the operation synchronously and returns a promise whose rejection is swallowed). A case that
    // wants the "unwired" shape (a bare harness) passes `detach: false` and the helper's own try/catch
    // fallback runs the write inline instead.
    ...(detach ? {
      _detachOwnerMutation: (_label, operation) => {
        try { return Promise.resolve(operation()); } catch (error) { return Promise.reject(error); }
      },
    } : {}),
    // The row commit the pin write must wait for (production: createSessionWithStartupTaskWithRetry).
    createSessionWithStartupTaskWithRetry: () => persistence,
    dbModule: {
      getSessionLeadModel: () => null,
      getSessionLeadEffort: () => null,
      ...(noReader ? {} : {
        getSetting: (key, fallback) => {
          getSettingKeys.push(key);
          if (readThrows) throw readThrows;
          return key === 'claude_lead_default_model' ? storedDefault : fallback;
        },
      }),
    },
    // The post-spawn deps the real function touches on its way to the return (all no-ops here): the
    // argv/session wiring only matters up to the spawn this harness observes.
    createPtyStartupReservation: () => ({}),
    _isAgentWorktreePath: () => false,
    parseSessionStartMs: () => 0,
    _attentionMarkerMs: () => 0,
    _setSessionAttentionFields: () => {},
    _viewerArbitration: () => {},
    _retireResumeGenerationLocalState: () => {},
    _subscribeStateSyncClient: () => {},
    _stateSyncCreateSubscriptionOptions: () => ({}),
    _resyncViewingForSession: () => {},
    sessionEvents: { emit: () => {} },
    telemetry: { track: () => {} },
    statusHooks: { registerSession: () => {} },
    detectAgentType: () => createAgentType,
    encodeClaudeProjectEntry: (cwd) => cwd,
    encodeProjectEntry: (cwd) => cwd,
    _sessionMcpProfileSetting: () => '',
    _prepareScrollbackForSession: () => {},
    // The restore path's `_isRestore` case reads these on its way through.
    restoreRuntime: { beginRestoreState: () => {} },
    _markRestoreInterruptionWaiting: () => {},
    _providerRunningHoldMsForSession: () => 0,
  }));
  const state = {
    id, cmd: createAgentType, args, cwd: '/work', createAgentType, msg, leadRoute,
    preparedLaunchPlan: { generation: 1, cwdIsDirectory: false }, cols: 80, rows: 24,
    env: { ...env }, ws: null, modelProcessGeneration, ptyStartupAttempt: {},
  };
  providerProcess.createProviderSession(state);
  // Drive the deferred write: settle the persistence promise, then drain the microtask queue.
  const flush = async ({ reject } = {}) => {
    if (reject) settlePersistence.reject(reject); else settlePersistence.resolve(true);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { spawned, state, diagnostics, pinWrites, getSettingKeys, sessionRegistry, flush };
}

/** The `lead-model-launch-default` diagnostics a run recorded (usually zero or one). */
function launchDefaultDiagnostics(out) {
  return out.diagnostics.filter((d) => d.event === 'lead-model-launch-default');
}

/* --- The owner default is the model source, and the session is pinned to it. ------------ */

test('a fresh Claude lead create launches --model <owner default>, pins it, and records the rung', async () => {
  const args = ['--resume', 'fresh-thread'];
  const out = freshCreateArgv({ msg: {}, args, storedDefault: { v: 1, model: 'model-alpha', set_at: '2026-11-21T00:00:00.000Z' } });

  assert.equal(out.spawned.length, 1, 'the fresh create reached its spawn');
  assert.deepEqual(out.spawned[0].args, [...reportAddDir, '--resume', 'fresh-thread', '--model', 'model-alpha'],
    'the spawned argv names the owner default explicitly (never the CLI global settings.json model)');
  assert.equal(out.state.args, args, 'session.args / startup_tasks args stay byte for byte (the pin rides the argv only)');

  // The value that reaches `startup_tasks.model_id` and the session object is built from state.model_id
  // (parts/02-create-provider.js:894 `model_id: state.model_id`); state.model_id is where this is
  // observable without a live server.
  assert.equal(out.state.model_id, 'model-alpha', 'the resolved model is recorded on the session for the chip');

  // The pin write is a CHILD row of ctm_sessions, so it is deferred until the
  // session's `_startupPersistence` resolves — NOT fired synchronously during createProviderSession.
  assert.deepEqual(out.pinWrites, [], 'no pin write while the session row is still uncommitted');
  await out.flush();

  assert.deepEqual(out.pinWrites, [{ ctmSessionId: 'tab-1', agent: 'claude', model: 'model-alpha',
    opts: { source: 'ctm-default', processGeneration: 42 } }],
    'exactly one pin write, at THIS spawn\'s reserved generation, sourced ctm-default so restores replay it');

  assert.deepEqual(launchDefaultDiagnostics(out),
    [{ id: 'tab-1', event: 'lead-model-launch-default', detail: { applied: true, reason: '', model: 'model-alpha', rung: 'owner_default' } }],
    'the rung and the applied flag are REPORTed');
  assert.equal(out.diagnostics.some((d) => d.event === 'lead-model-default-pin-failed'), false, 'a clean write reports no failure');
});

test('a pin write that throws is REPORTed and never blocks the launch', async () => {
  const out = freshCreateArgv({ msg: {}, storedDefault: { model: 'model-alpha' }, writeThrows: new Error('pin store locked') });
  assert.equal(out.spawned.length, 1, 'the launch still happens');
  assert.deepEqual(out.spawned[0].args, [...reportAddDir, '--resume', 'fresh-thread', '--model', 'model-alpha']);
  // The owner write is DETACHED (fire-and-forget), so its rejection settles on a microtask after the
  // row commits — production behaves the same way (`_detachOwnerMutation` never awaits).
  await out.flush();
  const failed = out.diagnostics.find((d) => d.event === 'lead-model-default-pin-failed');
  assert.ok(failed, `the failure is never swallowed: ${JSON.stringify(out.diagnostics)}`);
  assert.match(failed.detail.message, /pin store locked/);
});

/* --- The create pick wins the ladder, and the default is never even read. ---------------- */

test('a create pick (msg.model_id) wins over the owner default (rung create_pick)', async () => {
  const out = freshCreateArgv({ msg: { model_id: 'model-beta' }, storedDefault: { model: 'model-alpha' } });

  assert.deepEqual(out.spawned[0].args, [...reportAddDir, '--resume', 'fresh-thread', '--model', 'model-beta']);
  assert.deepEqual(out.getSettingKeys, [], 'the default is not even read once the create pick resolves the rung');
  await out.flush();
  assert.deepEqual(out.pinWrites.map((w) => w.model), ['model-beta']);
  assert.equal(out.state.model_id, 'model-beta');
  assert.equal(launchDefaultDiagnostics(out)[0].detail.rung, 'create_pick');
});

/* --- The caller's own rung (argv flag / launch env) is left alone. ------------------------ */

test('a caller --model flag or ANTHROPIC_MODEL is left untouched and never pinned', () => {
  // Rung a: an argv that already names a model.
  const flaggedArgs = ['--resume', 'fresh-thread', '--model', 'caller-model'];
  const flagged = freshCreateArgv({ msg: {}, args: flaggedArgs, storedDefault: { model: 'model-alpha' } });
  assert.deepEqual(flagged.spawned[0].args, [...reportAddDir, ...flaggedArgs], 'the caller argv is byte for byte');
  assert.deepEqual(flagged.pinWrites, [], 'a kept caller model is never overwritten on the pin store');
  assert.equal(flagged.state.model_id, undefined, 'nothing applied, so the session model is untouched');
  assert.deepEqual(launchDefaultDiagnostics(flagged)[0].detail,
    { applied: false, reason: 'explicit_model_flag', model: 'model-alpha', rung: 'owner_default' });

  // Rung a: ANTHROPIC_MODEL in the LAUNCH env is the caller's own choice too.
  const envArgs = ['--resume', 'fresh-thread'];
  const envOut = freshCreateArgv({ msg: {}, args: envArgs, env: { ANTHROPIC_MODEL: 'caller-env-model' }, storedDefault: { model: 'model-alpha' } });
  assert.deepEqual(envOut.spawned[0].args, [...reportAddDir, ...envArgs]);
  assert.deepEqual(envOut.pinWrites, []);
  assert.deepEqual(launchDefaultDiagnostics(envOut)[0].detail,
    { applied: false, reason: 'explicit_env_model', model: 'model-alpha', rung: 'owner_default' });
});

/* --- The empty ladder is exactly today's behaviour. -------------------------------------- */

test('an unset default and no pick keep today\'s argv, with no pin write and no diagnostic', () => {
  const args = ['--resume', 'fresh-thread'];
  const out = freshCreateArgv({ msg: {}, args, storedDefault: null });
  // The control: a dbModule with no `getSetting` at all is exactly today's shape (no owner default).
  const control = freshCreateArgv({ msg: {}, args: ['--resume', 'fresh-thread'], noReader: true });

  assert.deepEqual(out.spawned[0].args, [...reportAddDir, ...args], 'no --model is added to today\'s argv');
  assert.deepEqual(out.spawned[0].args, control.spawned[0].args, 'byte-for-byte the argv a box with no owner-default reader produces');
  assert.deepEqual(args, ['--resume', 'fresh-thread'], 'the caller argv was never mutated');
  assert.deepEqual(out.pinWrites, [], 'no default, no pin write');
  assert.deepEqual(launchDefaultDiagnostics(out), [], 'no model source, no diagnostic');
  assert.equal(out.state.model_id, undefined);
});

/* --- The exclusions: restore, worker, routed lead, non-Claude agent. */

test('a restore, a worker, a routed lead and a codex create are all untouched', () => {
  const stored = { model: 'model-alpha' };
  const args = ['--resume', 'fresh-thread'];

  const restore = freshCreateArgv({ msg: { _isRestore: true }, args, storedDefault: stored });
  assert.deepEqual(restore.spawned[0].args, [...reportAddDir, ...args], 'a restore replays its pin, never the default');
  assert.deepEqual(launchDefaultDiagnostics(restore), []);
  assert.deepEqual(restore.pinWrites, []);

  const worker = freshCreateArgv({ msg: { agentRole: 'worker' }, args, storedDefault: stored });
  assert.deepEqual(worker.spawned[0].args, args, 'a delegated worker has its own model path and no report directory');
  assert.deepEqual(launchDefaultDiagnostics(worker), []);
  assert.deepEqual(worker.pinWrites, []);

  const routed = freshCreateArgv({ msg: {}, args, storedDefault: stored,
    leadRoute: { routeId: 'r1', alias: 'r1', model: 'deepseek-v4p1-flash', env: {}, argsTransform: (a) => a } });
  assert.deepEqual(routed.spawned[0].args, [...reportAddDir, ...args], 'a routed lead is never default-pinned (the route owns the model)');
  assert.deepEqual(launchDefaultDiagnostics(routed), []);
  assert.deepEqual(routed.pinWrites, []);

  const codex = freshCreateArgv({ msg: {}, args: ['resume', 't1'], createAgentType: 'codex', storedDefault: stored });
  assert.deepEqual(codex.spawned[0].args, ['resume', 't1'], 'a codex create keeps its own -m/route path');
  assert.deepEqual(launchDefaultDiagnostics(codex), []);
  assert.deepEqual(codex.pinWrites, []);
});

/* --- A corrupt default is "no default", never a failed launch. --------------------------- */

test('inside the request zone the default is read from the control snapshot, never the raw main DB', async () => {
  // Live dev-instance repro: dbModule.getSetting threw CTM_MAIN_DB_REQUEST_FORBIDDEN in the WS
  // request zone, so the default was silently skipped. Production wires getLeadDefaultSetting (the snapshot).
  const forbidden = Object.assign(new Error('Main DB get is forbidden in request zone: WS /ws/message'), { code: 'CTM_MAIN_DB_REQUEST_FORBIDDEN' });
  const out = freshCreateArgv({ msg: {}, readThrows: forbidden, snapshotDefault: { v: 1, model: 'model-alpha', set_at: '2026-11-21T00:00:00.000Z' } });
  assert.deepEqual(out.spawned[0].args, [...reportAddDir, '--resume', 'fresh-thread', '--model', 'model-alpha']);
  assert.deepEqual(out.getSettingKeys, [], 'the raw main-DB reader is never called when the snapshot reader is wired');
  assert.equal(out.diagnostics.some((d) => d.event === 'lead-model-default-read-failed'), false);
  await out.flush();
  assert.deepEqual(out.pinWrites.map((w) => w.model), ['model-alpha']);
});

test('a corrupt stored default never blocks the launch (no --model, one read-failed diagnostic)', () => {
  const args = ['--resume', 'fresh-thread'];

  // A row whose JSON does not parse (the real getSetting JSON.parses it and would throw).
  const corrupt = freshCreateArgv({ msg: {}, args, storedDefault: '{not json' });
  assert.equal(corrupt.spawned.length, 1, 'the launch proceeds');
  assert.deepEqual(corrupt.spawned[0].args, [...reportAddDir, ...args], 'no --model is added');
  assert.ok(corrupt.diagnostics.some((d) => d.event === 'lead-model-default-read-failed'), `REPORTed, never thrown: ${JSON.stringify(corrupt.diagnostics)}`);
  assert.deepEqual(launchDefaultDiagnostics(corrupt), []);
  assert.deepEqual(corrupt.pinWrites, []);

  // A reader that throws outright (a locked settings table).
  const thrower = freshCreateArgv({ msg: {}, args, readThrows: new Error('settings table locked') });
  assert.equal(thrower.spawned.length, 1);
  assert.deepEqual(thrower.spawned[0].args, [...reportAddDir, ...args]);
  assert.match(thrower.diagnostics.find((d) => d.event === 'lead-model-default-read-failed').detail.message, /settings table locked/);
  assert.deepEqual(thrower.pinWrites, []);
});

/* --- Meta — 20 fresh creates interleaved with native pin writes on other ids. ---------------- */

test('meta: 20 fresh creates interleaved with 5 native pin writes on other ids all carry the default', async () => {
  const saved = process.env.ANTHROPIC_MODEL;
  // Proves no create reaches a CLI global through the PROCESS environment: the launch env the helper
  // sees is each create's own empty state.env, so this value must never appear on any argv.
  process.env.ANTHROPIC_MODEL = 'made-up-global-model';
  try {
    const nativeWrites = [];
    const runs = [];
    for (let n = 1; n <= 20; n += 1) {
      // Every 4th step, "another session" writes a native pin at a HIGHER generation on a DIFFERENT id.
      if (n % 4 === 1) {
        nativeWrites.push({ ctmSessionId: `native-${n}`, agent: 'claude', model: 'native-model',
          opts: { source: 'native-command', processGeneration: 900 + n } });
      }
      runs.push(freshCreateArgv({ msg: {}, args: ['--resume', `t-${n}`], id: `meta-${n}`, modelProcessGeneration: 100 + n,
        storedDefault: { model: 'model-alpha' } }));
    }

    assert.equal(runs.length, 20);
    for (let i = 0; i < runs.length; i += 1) {
      const n = i + 1;
      assert.deepEqual(runs[i].spawned[0].args, [...reportAddDir, '--resume', `t-${n}`, '--model', 'model-alpha'],
        `create ${n} carries the default regardless of the interleaved native writes`);
      assert.equal(runs[i].spawned[0].args.includes('made-up-global-model'), false, 'no create reads the process environment');
      assert.deepEqual(runs[i].getSettingKeys, ['claude_lead_default_model'], 'the default is read from CTM\'s OWN settings row, never a CLI global');
      // Each create's pin write is deferred until ITS OWN session row commits, so drain it.
      await runs[i].flush();
      assert.deepEqual(runs[i].pinWrites, [{ ctmSessionId: `meta-${n}`, agent: 'claude', model: 'model-alpha',
        opts: { source: 'ctm-default', processGeneration: 100 + n } }],
        'each create writes ITS OWN pin at ITS OWN reserved generation — no cross-session bleed');
      assert.equal(runs[i].diagnostics.some((d) => /failed/.test(d.event)), false, `no failure diagnostic on create ${n}`);
    }
    // The interleaved native rows are recorded out of band — they share no state with a create's argv.
    assert.equal(nativeWrites.length, 5);
  } finally {
    if (saved === undefined) delete process.env.ANTHROPIC_MODEL; else process.env.ANTHROPIC_MODEL = saved;
  }
});

/* --- The deferred write: after _startupPersistence, never synchronously, never on failure. */

test('the pin write waits for the session row (session._startupPersistence), never fires synchronously', async () => {
  const out = freshCreateArgv({ msg: {}, args: ['--resume', 'fresh-thread'], storedDefault: { model: 'model-alpha' } });
  assert.equal(out.spawned.length, 1, 'the fresh create reached its spawn');
  // createProviderSession has returned; the session is live in the registry with its uncommitted row.
  const session = out.sessionRegistry.get('tab-1');
  assert.ok(session, 'the created session is registered under its id');
  assert.equal(typeof session._startupPersistence?.then, 'function', 'and carries the row-commit promise');

  // Synchronously — and even after a full macrotask — nothing has been written: the write is parked on
  // `_startupPersistence`, so it cannot race the ctm_sessions insert (the FK parent) any more.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(out.pinWrites, [], 'the pin write did NOT happen before the session row landed');

  await out.flush();
  assert.deepEqual(out.pinWrites.map((w) => w.model), ['model-alpha'], 'it happens after the row commits');
});

test('a rejected session persistence writes no pin and records exactly one failure diagnostic', async () => {
  const out = freshCreateArgv({ msg: {}, args: ['--resume', 'fresh-thread'], storedDefault: { model: 'model-alpha' } });
  await out.flush({ reject: new Error('FOREIGN KEY constraint failed') });

  assert.deepEqual(out.pinWrites, [], 'a row that never landed writes no pin (nothing to point the FK at)');
  const failures = out.diagnostics.filter((d) => d.event === 'lead-model-default-pin-failed');
  assert.equal(failures.length, 1, `the failure is REPORTed exactly once: ${JSON.stringify(out.diagnostics)}`);
  assert.equal(failures[0].id, 'tab-1');
  assert.match(failures[0].detail.message, /FOREIGN KEY constraint failed/);
});

test('a failed spawn — no session, no persistence — writes no pin and records one failure diagnostic', async () => {
  const out = freshCreateArgv({ msg: {}, args: ['--resume', 'fresh-thread'], storedDefault: { model: 'model-alpha' }, spawnThrows: true });
  await out.flush();

  assert.equal(out.sessionRegistry.get('tab-1'), undefined, 'a failed spawn never registers a session');
  assert.deepEqual(out.pinWrites, [], 'no session, no pin write');
  const failures = out.diagnostics.filter((d) => d.event === 'lead-model-default-pin-failed');
  assert.equal(failures.length, 1, `the skipped write is REPORTed once: ${JSON.stringify(out.diagnostics)}`);
  assert.match(failures[0].detail.message, /_startupPersistence|never landed/);
});
