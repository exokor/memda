'use strict';

// The create/resume seam (createWorkerSession -> checkCallerAuthority) and the delegate route
// (`POST /api/sessions/delegate` -> caller_lead / external_lead_state / isLoopbackRemote). The
// module-level pins for the verifier and posture reader live in tests/external-lead-evidence.test.js.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const delegateWorker = require('../lib/session-create/delegate-worker');

let coreDb;
const tempDirs = [];

before(() => {
  coreDb = new Database(':memory:');
  coreDb.exec('CREATE TABLE agent_sessions (agent_session_id TEXT, ctm_session_id TEXT, provider_resume_id TEXT);');
});

after(() => {
  try { coreDb.close(); } catch { /* best-effort */ }
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

// A private world with an INVALID `.git` marker (exactly tests/delegate-worker-parent-resolution's
// makeLeadTree): a present marker is a discovery boundary, so resolveWorktreeRepoRoot refuses and the
// lead's scope is a plain `lead_cwd`, never an inherited repository.
function makeLeadTree() {
  const t = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ext-lead-')));
  tempDirs.push(t);
  fs.writeFileSync(path.join(t, '.git'), 'invalid marker: this private world is deliberately not a repository\n');
  const lead = path.join(t, 'lead');
  const other = path.join(t, 'other');
  fs.mkdirSync(lead, { recursive: true });
  fs.mkdirSync(other, { recursive: true });
  // An implementation brief must declare `## Files owned` (worker-brief.js: brief_owned_files_missing),
  // so both trees carry a launchable one; the file itself need not be inside the tree.
  const implBrief = '# brief\n\n## Files owned\n\n- `src/a.js`\n';
  fs.writeFileSync(path.join(lead, 'brief.md'), implBrief);
  fs.writeFileSync(path.join(other, 'brief.md'), implBrief);
  return { t, lead, other };
}

function makeCreateDeps({ liveSessions = new Map(), workerRows = new Map() } = {}) {
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ext-data-')));
  tempDirs.push(dataDir);
  let minted = 0;
  const deps = {
    getDataDir: () => dataDir,
    oauthProxyPort: () => 3459,
    homedir: os.homedir(),
    findProjectConfig: () => null,
    listProviders: async () => [{ id: 'route-x', enabled: true, routable: true, base_url: 'http://127.0.0.1:1', upstream_apis: ['anthropic-messages'] }],
    oauthProxySupervisor: {
      isRunning: () => true, start: () => ({ ok: true }), waitForHealth: async () => true,
      pushRoutesNow: async () => {}, probeRoute: async () => ({ reachable: true }),
      mintWorkerToken: async () => { minted += 1; return `minted-${minted}`; },
      revokeWorkerToken: async () => {},
    },
    createSession: async () => { throw new Error('createSession must not be reached'); },
    getSession: (id) => liveSessions.get(id) || null,
    destroySession: async () => true,
    retireStartupTask: async () => ({ retired: true }),
    dbModule: {
      getDomainDb: () => coreDb,
      getWorkerSession: (id) => workerRows.get(id) || null,
      getAgentSessionByCtmId: () => null,
    },
  };
  return { deps, mintedCount: () => minted, dataDir };
}

// The injectable proc: a live, same-uid process whose argv names the harness, cwd matches, and
// its start-time token matches the claim the test names.
function extProc({ cwd, harness = 'claude', pid = 4242, ppid = 1, uid = process.getuid(), workerPids = [], startTime = 'ticks:4242' } = {}) {
  return {
    platform: process.platform === 'darwin' ? 'darwin' : 'linux',
    currentUserKey: () => uid,
    readProc: (asked) => (asked === pid ? { uid, ppid, argv: ['node', `${harness}`, '-p'], cwd, startTime } : { uid, ppid: 1, argv: ['init'], cwd: '/' }),
    listWorkerPids: () => new Set(workerPids),
  };
}

const CLAUDE_ID = 'ext:claude:abcdefgh1234';
const CODEX_ID = 'ext:codex:abcdefgh1234';

// ── A verified ext: create succeeds and records the evidence ──────────────────────────────
test('a verified ext:claude create reaches the launch with parent_resolution=external and externalLead recorded', async () => {
  const tree = makeLeadTree();
  const { deps, mintedCount } = makeCreateDeps();
  deps.proc = extProc({ cwd: tree.lead });
  let launched = null;
  deps.createSession = async (args) => { launched = args; throw new Error('stop here'); };
  delegateWorker.configure(deps);
  await assert.rejects(
    delegateWorker.createWorkerSession({
      briefPath: path.join(tree.lead, 'brief.md'), cwd: tree.lead, route: 'route-x', model: 'model-x', agent: 'claude',
      parentAgentSessionId: CLAUDE_ID, callerLead: { harness: 'claude', pid: 4242, cwd: tree.lead, start_time: 'ticks:4242' }, requireEvidence: true, remoteIsLoopback: true,
    }),
    (error) => { assert.equal(error.code, 'session_setup_failed', 'the launch reached createSession and died there'); return true; },
  );
  assert.ok(launched, 'the launch was not refused');
  assert.equal(launched.workerRow.parent_ctm_session_id, CLAUDE_ID);
  const launch = JSON.parse(launched.workerRow.launch_json);
  assert.equal(launch.parentResolution, 'external');
  assert.equal(launch.externalLead.harness, 'claude');
  assert.equal(launch.externalLead.pid, 4242);
  assert.equal(launch.externalLead.cwd, fs.realpathSync(tree.lead));
  assert.equal(typeof launch.externalLead.verified_at, 'string');
  assert.equal(mintedCount(), 1);
});

// ── Every failed value refuses with caller_unresolved/external_evidence_unverified ────────
describe('the failed value rides the 403', () => {
  const cases = [
    ['shape (relative cwd)', { harness: 'claude', pid: 4242, cwd: 'relative' }, 'unreadable'],
    ['harness disagrees with the id', { harness: 'codex', pid: 4242 }, 'unreadable'],
    ['uid_mismatch', { harness: 'claude', pid: 4242 }, 'uid_mismatch'],
    ['harness_mismatch', { harness: 'claude', pid: 4242 }, 'harness_mismatch'],
    ['cwd_mismatch', { harness: 'claude', pid: 4242, cwd: '/' }, 'cwd_mismatch'],
  ];
  for (const [name, override, failed] of cases) {
    test(name, async () => {
      const tree = makeLeadTree();
      const { deps, mintedCount } = makeCreateDeps();
      const proc = extProc({ cwd: tree.lead });
      // The process reports uid 4242's real owner, but the verifier's own current-user id differs: a mismatch.
      if (failed === 'uid_mismatch') proc.currentUserKey = () => (process.getuid() + 1) % 100000;
      if (failed === 'harness_mismatch') proc.readProc = (asked) => (asked === 4242 ? { uid: process.getuid(), ppid: 1, argv: ['node', 'codex', 'exec'], cwd: tree.lead, startTime: 'ticks:4242' } : null);
      deps.proc = proc;
      delegateWorker.configure(deps);
      await assert.rejects(
        delegateWorker.createWorkerSession({
          briefPath: path.join(tree.lead, 'brief.md'), cwd: tree.lead, route: 'route-x', model: 'model-x', agent: 'claude',
          parentAgentSessionId: CLAUDE_ID, callerLead: { cwd: tree.lead, start_time: 'ticks:4242', ...override }, requireEvidence: true, remoteIsLoopback: true,
        }),
        (error) => {
          assert.equal(error.code, 'caller_unresolved');
          assert.equal(error.status, 403);
          assert.equal(error.extra.reason, 'external_evidence_unverified');
          assert.equal(error.extra.failed, failed);
          return true;
        },
      );
      assert.equal(mintedCount(), 0, 'nothing minted for a refused caller');
    });
  }

  test('pid_dead and platform_unsupported', async () => {
    const tree = makeLeadTree();
    const dead = makeCreateDeps();
    dead.deps.proc = extProc({ cwd: tree.lead, pid: 4242 });
    dead.deps.proc.readProc = () => null;
    delegateWorker.configure(dead.deps);
    await assert.rejects(
      delegateWorker.createWorkerSession({ briefPath: path.join(tree.lead, 'brief.md'), cwd: tree.lead, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: CLAUDE_ID, callerLead: { harness: 'claude', pid: 4242, cwd: tree.lead, start_time: 'ticks:4242' }, requireEvidence: true, remoteIsLoopback: true }),
      (error) => { assert.equal(error.extra.failed, 'pid_dead'); return true; },
    );
    const plat = makeCreateDeps();
    plat.deps.proc = { ...extProc({ cwd: tree.lead }), platform: 'win32' };
    delegateWorker.configure(plat.deps);
    await assert.rejects(
      delegateWorker.createWorkerSession({ briefPath: path.join(tree.lead, 'brief.md'), cwd: tree.lead, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: CLAUDE_ID, callerLead: { harness: 'claude', pid: 4242, cwd: tree.lead, start_time: 'ticks:4242' }, requireEvidence: true, remoteIsLoopback: true }),
      (error) => { assert.equal(error.extra.failed, 'platform_unsupported'); return true; },
    );
  });
});

// ── An ancestor pid that is a live worker ─────────────────────────────────────────────────
test('an ext: caller whose ancestor is a live worker -> 403 worker_nesting_refused', async () => {
  const tree = makeLeadTree();
  const { deps, mintedCount } = makeCreateDeps();
  deps.proc = extProc({ cwd: tree.lead, ppid: 777 });
  deps.proc.readProc = (asked) => (asked === 4242 ? { uid: process.getuid(), ppid: 777, argv: ['node', 'claude'], cwd: tree.lead, startTime: 'ticks:4242' } : { uid: process.getuid(), ppid: 1, argv: ['bash'], cwd: '/' });
  deps.proc.listWorkerPids = () => new Set([777]);
  delegateWorker.configure(deps);
  await assert.rejects(
    delegateWorker.createWorkerSession({
      briefPath: path.join(tree.lead, 'brief.md'), cwd: tree.lead, route: 'route-x', model: 'model-x', agent: 'claude',
      parentAgentSessionId: CLAUDE_ID, callerLead: { harness: 'claude', pid: 4242, cwd: tree.lead, start_time: 'ticks:4242' }, requireEvidence: true, remoteIsLoopback: true,
    }),
    (error) => {
      assert.equal(error.code, 'worker_nesting_refused');
      assert.equal(error.status, 403);
      return true;
    },
  );
  assert.equal(mintedCount(), 0);
});

// ── An ext:codex posture comes from the rollout turn context ──────────────────────────────
test('ext:codex read-only -> 403 worker_exceeds_lead_sandbox; workspace-write -> confined worker', async () => {
  const tree = makeLeadTree();
  const readOnly = makeCreateDeps();
  readOnly.deps.proc = extProc({ cwd: tree.lead, harness: 'codex' });
  readOnly.deps.resolveAgentModelsOffThread = async () => [{
    id: CODEX_ID,
    turnContext: { cwd: tree.lead, sandbox: { type: 'read-only', networkAccess: false, writableRoots: [] }, allowedDomains: null },
  }];
  delegateWorker.configure(readOnly.deps);
  await assert.rejects(
    delegateWorker.createWorkerSession({
      briefPath: path.join(tree.lead, 'brief.md'), cwd: tree.lead, route: 'route-x', model: 'model-x', agent: 'claude',
      parentAgentSessionId: CODEX_ID, callerLead: { harness: 'codex', pid: 4242, cwd: tree.lead, start_time: 'ticks:4242' }, requireEvidence: true, remoteIsLoopback: true,
    }),
    (error) => {
      assert.equal(error.code, 'worker_exceeds_lead_sandbox');
      assert.equal(error.status, 403);
      assert.equal(error.extra.lead_posture.sandbox, 'read-only');
      return true;
    },
  );

  const write = makeCreateDeps();
  write.deps.proc = extProc({ cwd: tree.lead, harness: 'codex' });
  write.deps.resolveAgentModelsOffThread = async () => [{
    id: CODEX_ID,
    turnContext: { cwd: tree.lead, sandbox: { type: 'workspace-write', networkAccess: false, writableRoots: [tree.lead] }, allowedDomains: null },
  }];
  let launched = null;
  write.deps.createSession = async (args) => { launched = args; throw new Error('stop'); };
  delegateWorker.configure(write.deps);
  await assert.rejects(
    delegateWorker.createWorkerSession({
      briefPath: path.join(tree.lead, 'brief.md'), cwd: tree.lead, route: 'route-x', model: 'model-x', agent: 'claude',
      parentAgentSessionId: CODEX_ID, callerLead: { harness: 'codex', pid: 4242, cwd: tree.lead, start_time: 'ticks:4242' }, requireEvidence: true, remoteIsLoopback: true,
    }),
    (error) => { assert.equal(error.code, 'session_setup_failed'); return true; },
  );
  const launch = JSON.parse(launched.workerRow.launch_json);
  assert.equal(launch.leadPosture.sandbox, 'workspace-write');
  assert.equal(launch.parentResolution, 'external');
});

// ── Create level: the ext:claude posture is recorded ─────────────────────────────────────
test('ext:claude posture reads from its own settings and is recorded on the launch', async () => {
  const tree = makeLeadTree();
  fs.mkdirSync(path.join(tree.lead, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(tree.lead, '.claude', 'settings.json'), JSON.stringify({ sandbox: { enabled: true } }));
  const { deps } = makeCreateDeps();
  deps.proc = extProc({ cwd: tree.lead });
  let launched = null;
  deps.createSession = async (args) => { launched = args; throw new Error('stop'); };
  delegateWorker.configure(deps);
  await assert.rejects(
    delegateWorker.createWorkerSession({
      briefPath: path.join(tree.lead, 'brief.md'), cwd: tree.lead, route: 'route-x', model: 'model-x', agent: 'claude',
      parentAgentSessionId: CLAUDE_ID, callerLead: { harness: 'claude', pid: 4242, cwd: tree.lead, start_time: 'ticks:4242' }, requireEvidence: true, remoteIsLoopback: true,
    }),
    (error) => { assert.equal(error.code, 'session_setup_failed'); return true; },
  );
  const launch = JSON.parse(launched.workerRow.launch_json);
  // The `enabled: true` cwd layer confines the worker. `source` is external_claude_settings unless a
  // REAL higher layer (the machine's managed/home settings) is present-but-unreadable, which also
  // confines as unknown_default -- the three cases are pinned deterministically (injected fsp) in
  // tests/external-lead-evidence.test.js, so here we only assert the confinement is recorded.
  assert.ok(['external_claude_settings', 'unknown_default'].includes(launch.leadPosture.source), launch.leadPosture.source);
  assert.equal(launch.leadPosture.sandbox, 'workspace-write');
  assert.equal(launch.leadPosture.network, 'off');
});

// ── The worker cwd must be inside the verified lead tree ──────────────────────────────────
test('a worker cwd outside the verified ext: lead tree -> 400 worker_cwd_outside_lead', async () => {
  const tree = makeLeadTree();
  const { deps, mintedCount } = makeCreateDeps();
  deps.proc = extProc({ cwd: tree.lead });
  delegateWorker.configure(deps);
  await assert.rejects(
    delegateWorker.createWorkerSession({
      briefPath: path.join(tree.other, 'brief.md'), cwd: tree.other, route: 'route-x', model: 'model-x', agent: 'claude',
      parentAgentSessionId: CLAUDE_ID, callerLead: { harness: 'claude', pid: 4242, cwd: tree.lead, start_time: 'ticks:4242' }, requireEvidence: true, remoteIsLoopback: true,
    }),
    (error) => {
      assert.equal(error.code, 'worker_cwd_outside_lead');
      assert.equal(error.status, 400);
      assert.equal(error.extra.lead_cwd, fs.realpathSync(tree.lead));
      return true;
    },
  );
  assert.equal(mintedCount(), 0);
});

// ── The two blank-caller reasons ──────────────────────────────────────────────────────────
test('blank caller + external_lead_state=unidentified -> external_identity_missing; blank alone -> no_caller', async () => {
  const tree = makeLeadTree();
  const { deps } = makeCreateDeps();
  delegateWorker.configure(deps);
  await assert.rejects(
    delegateWorker.createWorkerSession({ briefPath: path.join(tree.lead, 'brief.md'), cwd: tree.lead, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: '', externalLeadState: 'unidentified' }),
    (error) => { assert.equal(error.code, 'caller_unresolved'); assert.equal(error.status, 403); assert.equal(error.extra.reason, 'external_identity_missing'); return true; },
  );
  await assert.rejects(
    delegateWorker.createWorkerSession({ briefPath: path.join(tree.lead, 'brief.md'), cwd: tree.lead, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: '' }),
    (error) => { assert.equal(error.code, 'caller_unresolved'); assert.equal(error.extra.reason, 'no_caller'); return true; },
  );
});

// ── The route seam ──────────────────────────────────────────────────────────────────
// lib/api/sessions.js exports only { configure, register }, so the handler is reached the way
// tests/delegate-worker-parent-resolution.test.js reaches it: lib/api-router.js is stubbed in
// require.cache for ONE registration and the real POST /api/sessions/delegate row is captured.
const ROUTE_TOKEN = 'ext-lead-runtime-token-' + 'c'.repeat(24);
let capturedDelegateRoute = null;

function captureDelegateRoute(configureDeps) {
  if (!capturedDelegateRoute) {
    const Module = require('node:module');
    const routerPath = require.resolve('../lib/api-router');
    const savedRouter = require.cache[routerPath];
    const captured = [];
    const stub = new Module(routerPath, null);
    stub.filename = routerPath;
    stub.loaded = true;
    stub.exports = { registerApiRoutes: (group, routes) => { for (const route of routes) captured.push({ group, ...route }); } };
    require.cache[routerPath] = stub;
    try {
      const sessionsApi = require('../lib/api/sessions');
      sessionsApi.configure(configureDeps);
      sessionsApi.register();
    } finally {
      if (savedRouter) require.cache[routerPath] = savedRouter; else delete require.cache[routerPath];
    }
    capturedDelegateRoute = captured.find((row) => row.method === 'POST' && row.path === '/api/sessions/delegate') || null;
    assert.ok(capturedDelegateRoute, 'POST /api/sessions/delegate is registered');
    return capturedDelegateRoute;
  }
  require('../lib/api/sessions').configure(configureDeps);
  return capturedDelegateRoute;
}

function routeDeps(delegateWorkerDep) {
  return {
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async (req) => req._testBody || {},
    programRouteReasonRefusal: () => null,
    delegateOverrideBasis: async () => null,
    getSession: () => null,
    dbModule: {},
    programContextFor: () => null,
    recordSessionDiagnostic: () => {},
    delegateWorker: delegateWorkerDep,
  };
}

async function callDelegate(route, body, remoteAddress, withBearer = true) {
  const res = { statusCode: null, body: null };
  const req = {
    method: 'POST',
    headers: withBearer ? { authorization: `Bearer ${ROUTE_TOKEN}` } : {},
    socket: { remoteAddress },
    _testBody: body,
  };
  await route.handler(req, res);
  return res;
}

describe('the delegate route', () => {
  let priorToken;
  before(() => { priorToken = process.env.CTM_TOKEN; process.env.CTM_TOKEN = ROUTE_TOKEN; });
  after(() => { if (priorToken === undefined) delete process.env.CTM_TOKEN; else process.env.CTM_TOKEN = priorToken; });

  test('a non-loopback remoteAddress with a valid bearer -> 403 caller_unresolved/external_not_local', async () => {
    const tree = makeLeadTree();
    let procCalls = 0;
    delegateWorker.configure({
      getDataDir: () => os.tmpdir(),
      validateWorkerCwd: async () => {},
      validateBriefPath: async () => {},
      proc: { platform: 'linux', currentUserKey: () => process.getuid(), readProc: () => { procCalls += 1; return null; }, listWorkerPids: () => new Set() },
      dbModule: {},
    });
    const route = captureDelegateRoute(routeDeps(delegateWorker));
    const res = await callDelegate(route, {
      brief_path: path.join(tree.lead, 'brief.md'), cwd: tree.lead, route: 'route-x', model: 'model-x', agent: 'claude',
      parent_agent_session_id: CLAUDE_ID, caller_lead: { harness: 'claude', pid: 4242, cwd: tree.lead, start_time: 'ticks:4242' },
    }, '10.1.2.3');
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.error, 'caller_unresolved');
    assert.equal(res.body.reason, 'external_not_local');
    assert.equal(procCalls, 0, 'the evidence is never read for a non-loopback caller');
  });

  test('no bearer -> 401 caller_unauthenticated and the evidence verifier is never called', async () => {
    const tree = makeLeadTree();
    let procCalls = 0;
    let createCalls = 0;
    const spyDelegateWorker = {
      createWorkerSession: async () => { createCalls += 1; return {}; },
    };
    void procCalls;
    const route = captureDelegateRoute(routeDeps(spyDelegateWorker));
    const res = await callDelegate(route, {
      brief_path: path.join(tree.lead, 'brief.md'), cwd: tree.lead, route: 'route-x', model: 'model-x', agent: 'claude',
      parent_agent_session_id: CLAUDE_ID, caller_lead: { harness: 'claude', pid: 4242, cwd: tree.lead, start_time: 'ticks:4242' },
    }, '127.0.0.1', false);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.error, 'caller_unauthenticated');
    assert.equal(createCalls, 0, 'the delegate (and so the verifier inside it) is never reached without a bearer');
  });
});

// ── The wait / resume / stop / parent-lookup verbs for an ext: lead ─────────────
// The handlers are driven DIRECTLY with a hand-built dep bag (requiring lib/api-router would classify
// this file integration, tools/tier-placement-lint.js) -- the same shape
// tests/worker-report-delivered-once.test.js uses. No test sleeps and none writes the real data dir:
// every worker named here is already terminal, its report file lives in a per-file tmp dir, and the
// waiter is a stub that answers 'timeout' at once. Invented ids only.
const crypto = require('node:crypto');
const obs = require('../lib/session-create/worker-observability');
const waitPayload = require('../lib/session-create/wait-payload');
const { createWorkerContinuation } = require('../lib/session-create/worker-continuation');
const { stopWorkerSession } = require('../lib/session-create/worker-stop');
const delegateWorkerModule = delegateWorker;
// lib/api/sessions is loaded LAZILY, on first use below, rather than at module load: loading the
// entry eagerly would bind S.registerApiRoutes to the REAL lib/api-router before the
// route-seam capture above installs its api-router stub, and that capture would stop working. The
// handlers are called directly here (no server is started), so a lazy load is equivalent.
let functions1 = null;
function sessionsApi() {
  if (!functions1) {
    require('../lib/api/sessions'); // binds S.* -- starts no server
    functions1 = require('../lib/api/sessions/parts/01-functions');
  }
  return functions1;
}

const EXT_A = 'ext:claude:abcdefgh1234';   // the owning external lead
const EXT_B = 'ext:codex:01929f00-abcd';   // a DIFFERENT external lead
const CTM_RAW = 'lead-thread';
const CTM_LEAD = 'ctm-lead-live';
const EXT_LEAD_LIFECYCLE_TOKEN = `ext-lead-lifecycle-token-${'z'.repeat(24)}`;

const ST = { dir: null, savedToken: undefined, rows: [], statusFor: () => ({ status: 'working', generation: 1 }) };
const realWaitForWorkers = obs.waitForWorkers;

function reportPathFor(id) { return path.join(ST.dir, 'worker-reports', `${id}.md`); }
function writeReport(id, text) {
  fs.mkdirSync(path.join(ST.dir, 'worker-reports'), { recursive: true });
  fs.writeFileSync(reportPathFor(id), text);
}
function extRow(id, parent, over = {}) {
  return {
    ctm_session_id: id, parent_ctm_session_id: parent, generation: 1, agent: 'claude',
    terminal_status: '', terminal_at: '', consumed_at: '', acknowledged_at: '', hide_at: '',
    report_path: reportPathFor(id), runtime_json: JSON.stringify({ generation: 1 }), launch_json: '{}',
    route_alias: '', model: '', ...over,
  };
}
function rowOf(id) { return ST.rows.find((row) => row.ctm_session_id === id) || null; }
function terminalStatusFor(id) {
  return { status: 'report_ready', generation: 1, report_path: reportPathFor(id), report_present: true, report_source: 'report' };
}
// The CTM resolver the swap keeps as its BASE: a provider thread id resolves to its live CTM id;
// everything else -- an ext: id included -- resolves to nothing, exactly as resolveParentCtmSessionId
// answers today.
function ctmResolveParent(_deps, input) {
  return String(input == null ? '' : input).trim() === CTM_RAW
    ? { parent_ctm_session_id: CTM_LEAD, parent_resolution: 'live' }
    : { parent_ctm_session_id: '', parent_resolution: 'unresolved' };
}
function timingOutHandle() {
  return { promise: Promise.resolve({ why: 'timeout', workerId: null, detail: null, decisions: [] }), release() {}, setGeneration() {} };
}
// Evidence, injected: a proc whose readProc answers for ONE pid with an argv that names the
// harness the id claims, a cwd that realpaths to the claimed dir, and this process's uid. The real
// defaultProc is exercised in the block above and by the dead-pid case below (a runner's
// own argv names no harness, so an injected proc is the only way to reach the OWNERSHIP comparison
// on the evidence-verifying resume path).
function evidenceProc({ harness = 'claude', pid = process.pid, cwd = ST.dir } = {}) {
  const argv = harness === 'codex' ? ['node', 'codex', 'exec'] : ['node', 'claude', '-p'];
  return {
    platform: 'linux',
    currentUserKey: () => process.getuid(),
    readProc: (p) => (p === pid ? { uid: process.getuid(), ppid: 1, argv, cwd, startTime: 'ticks:1' } : null),
    listWorkerPids: () => new Set(),
  };
}
const captured = { resume: null };

function testDeps(extra = {}) {
  return {
    sendJsonResponse: (res, statusCode, payload) => { res.statusCode = statusCode; res.body = payload; },
    readJsonRequestBody: async (req) => req._body || {},
    fs,
    // One LIVE CTM lead session (the caller-authority non-external branch requires a live session);
    // every other id -- the worker ids especially -- reads as not in memory.
    getSession: (id) => (id === CTM_LEAD ? { id: CTM_LEAD, cmd: 'claude', cwd: ST.dir, agentRole: 'lead' } : null),
    programContextFor: () => null,
    ownerEvidence: () => null,
    recordSessionDiagnostic: () => {},
    oauthProxySupervisor: {},
    // An injected proc reaches checkCallerAuthority through `deps.proc` (it is read before
    // defaultProc), so a test can satisfy the evidence check without a real harness argv.
    proc: extra.proc,
    delegateWorker: {
      resolveParentCtmSessionId: ctmResolveParent,
      getWorkerStatus: (id) => ST.statusFor(id),
      markAcknowledged: () => {}, markConsumed: () => {}, markAgentConsumed: () => {},
      ...(extra.delegateWorker || {}),
    },
    dbModule: {
      getWorkerSession: (id) => rowOf(id),
      getAgentSessionByCtmId: () => null,
      listWorkerSessionsByParent: (parent) => ST.rows.filter((row) => row.parent_ctm_session_id === parent),
      updateWorkerSession: (id, patch = {}) => { const row = rowOf(id); if (!row) return false; Object.assign(row, patch); return true; },
      getDomainDb: () => { throw new Error('no core db in this test'); },
      ...(extra.dbModule || {}),
    },
  };
}
function configureApi(extra = {}) { sessionsApi().configure(testDeps(extra)); }

function fakeReqRes(pathname, { method = 'GET', remoteAddress = '127.0.0.1', body = null } = {}) {
  const req = { method, headers: { authorization: `Bearer ${EXT_LEAD_LIFECYCLE_TOKEN}` }, socket: { remoteAddress }, _body: body };
  const res = {
    statusCode: null, body: null, writableEnded: false, on() {},
    writeHead(code) { this.statusCode = code; },
    end(text) { this.body = text ? JSON.parse(text) : null; },
  };
  return { req, res, url: new URL(`http://127.0.0.1${pathname}`) };
}

function startLifecycle() {
  sessionsApi();
  ST.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-lead-'));
  ST.savedToken = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = EXT_LEAD_LIFECYCLE_TOKEN;
  waitPayload._resetForTest();
  obs.waitForWorkers = timingOutHandle;
}
function stopLifecycle() {
  obs.waitForWorkers = realWaitForWorkers;
  if (ST.savedToken === undefined) delete process.env.CTM_TOKEN; else process.env.CTM_TOKEN = ST.savedToken;
  try { fs.rmSync(ST.dir, { recursive: true, force: true }); } catch { /* best-effort */ }
}

// ── GET /api/sessions/delegate/parent ────────────────────────────────────────────
describe('GET /api/sessions/delegate/parent for an ext: lead', () => {
  test('an ext: id answers 200 with parent_resolution external (itself)', async () => {
    configureApi();
    const { req, res, url } = fakeReqRes(`/api/sessions/delegate/parent?agent_session_id=${encodeURIComponent(EXT_A)}`);
    await functions1.handleDelegateParent(req, res, url);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.parent_ctm_session_id, EXT_A);
    assert.equal(res.body.parent_resolution, 'external');
  });

  test('a CTM thread id still resolves through the CTM resolver (unchanged)', async () => {
    configureApi();
    const { req, res, url } = fakeReqRes(`/api/sessions/delegate/parent?agent_session_id=${CTM_RAW}`);
    await functions1.handleDelegateParent(req, res, url);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.parent_ctm_session_id, CTM_LEAD);
    assert.equal(res.body.parent_resolution, 'live');
  });

  test('resolveParentCtmSessionId itself still answers "" for an ext: id (the untouched reader)', () => {
    const deps = { getSession: () => null, dbModule: { getDomainDb: () => { throw new Error('no core db'); } } };
    const resolved = delegateWorkerModule.resolveParentCtmSessionId(deps, EXT_A) || {};
    assert.equal(resolved.parent_ctm_session_id, '', 'the CTM-only resolver never names an ext: id');
    assert.equal(resolved.parent_resolution, 'unresolved');
  });
});

// ── The single-worker wait ─────────────────────────────────────────
describe('the single-worker wait for an ext: lead', () => {
  before(startLifecycle);
  after(stopLifecycle);

  function ownTerminalWorker() {
    const id = crypto.randomUUID();
    writeReport(id, 'worker report body');
    ST.rows = [extRow(id, EXT_A, { terminal_status: 'report_ready', terminal_at: '2026-11-23T00:00:00.000Z' })];
    ST.statusFor = () => terminalStatusFor(id);
    return id;
  }
  async function driveWait(id, lead, remoteAddress = '127.0.0.1') {
    configureApi();
    const { req, res, url } = fakeReqRes(
      `/api/sessions/${id}/worker-status?lead_agent_session_id=${encodeURIComponent(lead)}&wait_ms=1000&watch=off&include_report=1`,
      { remoteAddress },
    );
    await functions1.handleWorkerStatus(req, res, id, url);
    return res;
  }

  test('an ext lead waits on its own worker and is handed the terminal status', async () => {
    const id = ownTerminalWorker();
    const res = await driveWait(id, EXT_A);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.woke_on, 'terminal');
    assert.equal(res.body.status, 'report_ready');
  });

  test('a DIFFERENT ext: id is refused 403 worker_not_owned', async () => {
    const id = ownTerminalWorker();
    const res = await driveWait(id, EXT_B);
    assert.equal(res.statusCode, 403, JSON.stringify(res.body));
    assert.equal(res.body.error, 'worker_not_owned');
  });

  test('a CTM lead id on an ext-owned worker is refused 403 worker_not_owned', async () => {
    const extOwned = ownTerminalWorker();
    const forward = await driveWait(extOwned, CTM_RAW);
    assert.equal(forward.statusCode, 403, JSON.stringify(forward.body));
    assert.equal(forward.body.error, 'worker_not_owned');

    // ...the reverse: an ext: lead naming a CTM-owned worker.
    const ctmOwned = crypto.randomUUID();
    writeReport(ctmOwned, 'ctm worker report');
    ST.rows = [extRow(ctmOwned, CTM_LEAD, { terminal_status: 'report_ready', terminal_at: '2026-11-23T00:00:01.000Z' })];
    ST.statusFor = () => terminalStatusFor(ctmOwned);
    const reverse = await driveWait(ctmOwned, EXT_A);
    assert.equal(reverse.statusCode, 403, JSON.stringify(reverse.body));
    assert.equal(reverse.body.error, 'worker_not_owned');
  });

  test('a non-loopback ext: caller is refused 403 caller_unresolved / external_not_local', async () => {
    const id = ownTerminalWorker();
    const res = await driveWait(id, EXT_A, '10.0.0.5');
    assert.equal(res.statusCode, 403, JSON.stringify(res.body));
    assert.equal(res.body.error, 'caller_unresolved');
    assert.equal(res.body.reason, 'external_not_local');
  });
});

// ── The whole-set wait ─────────────────────────────────────────────────
describe('the whole-set wait for an ext: lead', () => {
  before(startLifecycle);
  after(stopLifecycle);

  async function driveSet(lead, remoteAddress = '127.0.0.1') {
    configureApi();
    const { req, res, url } = fakeReqRes(
      `/api/sessions/workers/wait?lead_agent_session_id=${encodeURIComponent(lead)}&wait_ms=1000&watch=off&include_report=1`,
      { remoteAddress },
    );
    await functions1.handleWorkersWait(req, res, url);
    return res;
  }

  test('an ext lead is answered with its own pending terminal worker', async () => {
    const id = crypto.randomUUID();
    writeReport(id, 'whole-set worker report');
    ST.rows = [extRow(id, EXT_A, { terminal_status: 'report_ready', terminal_at: '2026-11-23T00:00:00.000Z' })];
    ST.statusFor = () => terminalStatusFor(id);
    const res = await driveSet(EXT_A);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.woke_on, 'terminal');
    assert.equal(res.body.worker.ctm_session_id, id);
    assert.equal(res.body.worker.status, 'report_ready');
  });

  test('a different ext: id sees an empty set -- the whole-set wait is scoped, never another lead’s workers', async () => {
    const id = crypto.randomUUID();
    writeReport(id, 'whole-set worker report');
    ST.rows = [extRow(id, EXT_A, { terminal_status: 'report_ready', terminal_at: '2026-11-23T00:00:00.000Z' })];
    ST.statusFor = () => terminalStatusFor(id);
    const res = await driveSet(EXT_B);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.woke_on, 'timeout');
    assert.deepEqual(res.body.workers, [], 'no worker of another lead is ever in scope');
  });

  test('a non-loopback ext: caller is refused 403 caller_unresolved / external_not_local', async () => {
    const res = await driveSet(EXT_A, '10.0.0.5');
    assert.equal(res.statusCode, 403, JSON.stringify(res.body));
    assert.equal(res.body.error, 'caller_unresolved');
    assert.equal(res.body.reason, 'external_not_local');
  });
});

// ── Resume ───────────────────────────────────────────────────────────────
describe('resume for an ext: lead', () => {
  before(startLifecycle);
  after(stopLifecycle);

  function continuationWith(proc) {
    return createWorkerContinuation({
      getDeps: () => testDeps({ proc }),
      helpers: { resolveParent: ctmResolveParent },
    });
  }

  test('the route threads caller_lead / external_lead_state / the loopback flag into the continuation', async () => {
    captured.resume = null;
    configureApi({
      delegateWorker: {
        resumeWorkerSession: async (id, opts) => { captured.resume = { id, opts }; return { accepted: true, ctm_session_id: id }; },
      },
    });
    const id = crypto.randomUUID();
    const callerLead = { harness: 'claude', pid: process.pid, cwd: ST.dir, start_time: 'ticks:1' };
    const { req, res } = fakeReqRes(`/api/sessions/${id}/worker-resume`, {
      method: 'POST', body: { text: 'go', clientMessageId: 'cmsg-1', parent_agent_session_id: EXT_A, caller_lead: callerLead, external_lead_state: 'identified' },
    });
    await functions1.handleWorkerResume(req, res, id);
    assert.equal(captured.resume.id, id);
    assert.deepEqual(captured.resume.opts.callerLead, callerLead, 'the caller’s own process claim rides the resume');
    assert.equal(captured.resume.opts.externalLeadState, 'identified');
    assert.equal(captured.resume.opts.remoteIsLoopback, true);
  });

  test('a DIFFERENT ext: id on an ext-owned worker is refused 403 worker_not_owned', async () => {
    const id = crypto.randomUUID();
    ST.rows = [extRow(id, EXT_A)];
    const cont = continuationWith(evidenceProc({ harness: 'codex' }));
    const result = await cont.resumeWorkerSession(id, {
      message: 'go', clientMessageId: 'cmsg-2', parentAgentSessionId: EXT_B, remoteIsLoopback: true,
      callerLead: { harness: 'codex', pid: process.pid, cwd: ST.dir, start_time: 'ticks:1' },
    });
    assert.equal(result.accepted, false);
    assert.equal(result.code, 'worker_not_owned', JSON.stringify(result));
    assert.equal(result.http_status, 403);
  });

  test('a CTM lead id on an ext-owned worker is refused 403 worker_not_owned', async () => {
    const extOwned = crypto.randomUUID();
    ST.rows = [extRow(extOwned, EXT_A)];
    const forward = await continuationWith(evidenceProc()).resumeWorkerSession(extOwned, {
      message: 'go', clientMessageId: 'cmsg-3', parentAgentSessionId: CTM_RAW,
    });
    assert.equal(forward.accepted, false);
    assert.equal(forward.code, 'worker_not_owned', JSON.stringify(forward));

    const ctmOwned = crypto.randomUUID();
    ST.rows = [extRow(ctmOwned, CTM_LEAD)];
    const reverse = await continuationWith(evidenceProc()).resumeWorkerSession(ctmOwned, {
      message: 'go', clientMessageId: 'cmsg-4', parentAgentSessionId: EXT_A, remoteIsLoopback: true,
      callerLead: { harness: 'claude', pid: process.pid, cwd: ST.dir, start_time: 'ticks:1' },
    });
    assert.equal(reverse.accepted, false);
    assert.equal(reverse.code, 'worker_not_owned', JSON.stringify(reverse));
  });

  test('resume re-verifies evidence -- a dead pid is refused caller_unresolved / external_evidence_unverified', async () => {
    const id = crypto.randomUUID();
    ST.rows = [extRow(id, EXT_B)];
    // No injected proc: the REAL defaultProc reads /proc. 0x7ffffff0 is above the default pid_max,
    // so there is no such entry and the claim is refused as a dead pid.
    const cont = createWorkerContinuation({ getDeps: () => testDeps(), helpers: { resolveParent: ctmResolveParent } });
    const result = await cont.resumeWorkerSession(id, {
      message: 'go', clientMessageId: 'cmsg-5', parentAgentSessionId: EXT_B, remoteIsLoopback: true,
      callerLead: { harness: 'codex', pid: 0x7ffffff0, cwd: ST.dir, start_time: 'ticks:1' },
    });
    assert.equal(result.accepted, false);
    assert.equal(result.code, 'caller_unresolved', JSON.stringify(result));
    assert.equal(result.reason, 'external_evidence_unverified');
  });

  test('a non-loopback ext: caller is refused caller_unresolved / external_not_local before any evidence read', async () => {
    const id = crypto.randomUUID();
    ST.rows = [extRow(id, EXT_B)];
    const cont = continuationWith(evidenceProc({ harness: 'codex' }));
    const result = await cont.resumeWorkerSession(id, {
      message: 'go', clientMessageId: 'cmsg-6', parentAgentSessionId: EXT_B, remoteIsLoopback: false,
      callerLead: { harness: 'codex', pid: process.pid, cwd: ST.dir, start_time: 'ticks:1' },
    });
    assert.equal(result.accepted, false);
    assert.equal(result.code, 'caller_unresolved', JSON.stringify(result));
    assert.equal(result.reason, 'external_not_local');
  });
});

// ── Stop requires the ownership allow ─────────────────────────────────────────────────
describe('stop for an ext: lead', () => {
  before(startLifecycle);
  after(stopLifecycle);

  function stopImplFor() {
    // stop carries NO evidence: the resolver swap + the loopback flag are all it needs, so the
    // REAL stopWorkerSession runs against the hand-built deps.
    return (id, opts) => stopWorkerSession(id, opts, testDeps(), { resolveParent: ctmResolveParent });
  }
  async function driveStop(id, lead, remoteAddress = '127.0.0.1', extraBody = {}) {
    configureApi({ delegateWorker: { stopWorkerSession: stopImplFor() } });
    const { req, res } = fakeReqRes(`/api/sessions/${id}/worker-stop`, {
      method: 'POST', remoteAddress, body: { parent_agent_session_id: lead, ...extraBody },
    });
    await functions1.handleWorkerStop(req, res, id);
    return res;
  }

  test('the owning ext lead stops its own worker (202 stopping)', async () => {
    const id = crypto.randomUUID();
    ST.rows = [extRow(id, EXT_A)];
    const res = await driveStop(id, EXT_A);
    assert.equal(res.statusCode, 202, JSON.stringify(res.body));
    assert.equal(res.body.accepted, true);
    assert.equal(res.body.status, 'stopping');
  });

  test('a DIFFERENT ext: id is refused 403 worker_not_owned', async () => {
    const id = crypto.randomUUID();
    ST.rows = [extRow(id, EXT_A)];
    const res = await driveStop(id, EXT_B);
    assert.equal(res.statusCode, 403, JSON.stringify(res.body));
    assert.equal(res.body.code, 'worker_not_owned');
  });

  test('a CTM lead id on an ext-owned worker is refused 403 worker_not_owned', async () => {
    const extOwned = crypto.randomUUID();
    ST.rows = [extRow(extOwned, EXT_A)];
    const forward = await driveStop(extOwned, CTM_RAW);
    assert.equal(forward.statusCode, 403, JSON.stringify(forward.body));
    assert.equal(forward.body.code, 'worker_not_owned');

    const ctmOwned = crypto.randomUUID();
    ST.rows = [extRow(ctmOwned, CTM_LEAD)];
    const reverse = await driveStop(ctmOwned, EXT_A);
    assert.equal(reverse.statusCode, 403, JSON.stringify(reverse.body));
    assert.equal(reverse.body.code, 'worker_not_owned');
  });

  test('a non-loopback ext: caller is refused 403 caller_unresolved / external_not_local', async () => {
    const id = crypto.randomUUID();
    ST.rows = [extRow(id, EXT_A)];
    const res = await driveStop(id, EXT_A, '10.0.0.5');
    assert.equal(res.statusCode, 403, JSON.stringify(res.body));
    assert.equal(res.body.code, 'caller_unresolved');
    assert.equal(res.body.reason, 'external_not_local');
  });
});

// ── The delegate RESPONSE for an ext: lead ───────────────────────────────────────────────
describe('the delegate response names the external-lead wake branch', () => {
  before(startLifecycle);
  after(stopLifecycle);

  test('a worker created for an ext: lead answers lead_wake wait / lead_wake_branch external-lead', async () => {
    configureApi({
      delegateWorker: {
        createWorkerSession: async () => ({ accepted: true, ctm_session_id: 'w-created', parent_ctm_session_id: EXT_A, worker_profile: 'implementation' }),
      },
    });
    const { req, res, url } = fakeReqRes('/api/sessions/delegate', {
      method: 'POST', body: { parent_agent_session_id: EXT_A, caller_lead: { harness: 'claude', pid: process.pid, cwd: ST.dir, start_time: 'ticks:1' } },
    });
    void url;
    await functions1.handleDelegateSession(req, res);
    assert.equal(res.statusCode, 201, JSON.stringify(res.body));
    assert.equal(res.body.lead_wake, 'wait');
    assert.equal(res.body.lead_wake_branch, 'external-lead');
  });
});
