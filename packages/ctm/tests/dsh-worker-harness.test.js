'use strict';

// a delegated worker whose agent is `dsh` is created through the SAME worker door as every other
// agent (delegate-worker.js createWorkerSession), but its launch spec carries NO argv -- it is one
// ACP child. This pins the three things the acceptance criteria name, with FAKES only (no real
// `dsh` binary is ever spawned):
//   1. the create request reaches deps.createSession with the worker's own token, the brief as the
//      first prompt, the routed pick and the MCP set (the shape lib/session-create/dsh-session.js
//      turns into dshRuntime.start + dshRuntime.prompt);
//   2. the worker TABLE / launch recipe name its harness `'dsh-acp'` (never `'claude-code'`);
//   3. getWorkerStatus reads the report from the dsh runtime's accumulated final text, reporting
//      `report_source: 'final_result'` -- the EXISTING final_result source, not a new one.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const delegateWorker = require('../lib/session-create/delegate-worker');
const { getDataDir } = require('../lib/data-dir');
// The probe shim path comes from the product helper, never a spelled-out layout literal.
const { probeShimPathFor } = require('../lib/lane-probe/mount');

// The tools repo root — what the probe mount resolves its shim path against
// (lib/lane-probe/mount.js#buildProbeMount defaults `repoRoot` to its own `path.resolve(__dirname,'..','..','..')`,
// i.e. three levels up from packages/ctm/lib/lane-probe/).
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

// The live lead every launch delegates FROM (the caller-authority check runs first in createWorkerSession).
const LEAD = 'lead-ctm-id';

function makeDeps({ providers = [] } = {}) {
  const calls = { mintWorkerToken: 0, createSession: 0, revokeToken: 0 };
  const deps = {
    getDataDir: () => os.tmpdir(),
    oauthProxyPort: () => 3459,
    findProjectConfig: () => ({ data: {} }),
    homedir: () => os.tmpdir(),
    listProviders: async () => providers,
    oauthProxySupervisor: {
      isRunning: () => true,
      start: () => ({ ok: true }),
      waitForHealth: async () => true,
      pushRoutesNow: async () => {},
      probeRoute: async () => ({ reachable: true }),
      mintWorkerToken: async () => { calls.mintWorkerToken += 1; return 'ctmw_' + 'b'.repeat(32); },
      revokeToken: async () => { calls.revokeToken += 1; },
    },
    createSession: async () => ({ id: 'unset' }),
    getSession: () => null,
    dbModule: {},
  };
  return { deps, calls };
}

// A brief with no "## Files owned" section: valid for BOTH profiles (a review worker must own
// nothing; an implementation worker may own nothing). `ownsFiles` adds the section.
async function withTempBrief(fn, { ownsFiles = true } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-worker-'));
  const briefPath = path.join(cwd, 'brief.md');
  fs.writeFileSync(briefPath, `# brief\n\nDeliver the scoped change.\n${ownsFiles ? '\n## Files owned\n\n- `src/example.js`\n' : ''}`);
  try {
    return await fn({ cwd, briefPath });
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

const ROUTE = { id: 'dsh-route', enabled: true, routable: true, upstream_apis: ['anthropic-messages'], base_url: '', worker_capabilities: [] };

// One create that captures every observable the dsh path must produce: the createSession options,
// the worker row (launch_json/runtime_json) and the live session object.
async function createDshWorker({ workerProfile = 'implementation', briefOptions } = {}) {
  return withTempBrief(async ({ cwd, briefPath }) => {
    const { deps, calls } = makeDeps({ providers: [ROUTE] });
    const dataDir = path.join(cwd, 'data');
    let row = null;
    let session = null;
    let createOptions = null;
    deps.getDataDir = () => dataDir;
    deps.createSession = async (options) => {
      calls.createSession += 1;
      createOptions = options;
      row = options.workerRow;
      session = { id: options.id, cwd, _startupPersistence: Promise.resolve(true) };
      return session;
    };
    deps.getSession = (id) => (id === LEAD ? { id: LEAD, cwd } : session);
    deps.dbModule = {
      getWorkerSession: () => row,
      getAgentSessionByCtmId: () => ({ ctm_session_id: createOptions ? createOptions.id : '' }),
    };
    deps.captureWorkerProgress = async () => ({
      scope: 'workspace', atMs: 1, filesChanged: 0, linesAdded: 0, linesRemoved: 0,
      untrackedFiles: 0, fingerprint: 'baseline', error: '', partial: false,
    });
    delegateWorker.configure(deps);
    const result = await delegateWorker.createWorkerSession({
      cwd, briefPath, agent: 'dsh', route: 'dsh-route', model: 'vendor/model-a',
      workerProfile, parentAgentSessionId: LEAD,
    });
    return { result, row, session, createOptions, calls, cwd, briefPath, dataDir };
  }, briefOptions);
}

// This test asserts the
// probe mount EXACTLY, so it creates one worker with the door ON (the default) and one with
// CTM_PROBE_DOOR=0, pinning the env names its assertions depend on — the flag, the two the mount's port
// reader consults (lib/chrome-door/mount.js#ctmPort: CTM_PORT, then DEV_CTM_PORT) and CTM_RELATED_SITES
// — and restoring all of them afterwards.
// Inside the call, never at module top level: an inherited CTM_PORT would otherwise decide the `--port`
// the entry carries.
//
// `on` pins CTM_RELATED_SITES=0 so the pinned map stays the byte-exact shape from before related sites (the
// intent); `onWithRelated` takes it ON (the default) and pins the ONE arg it adds.
async function withPinnedDoorEnv() {
  const keys = ['CTM_PROBE_DOOR', 'CTM_PORT', 'DEV_CTM_PORT', 'CTM_RELATED_SITES'];
  const saved = keys.map((key) => [key, process.env[key]]);
  for (const key of keys) delete process.env[key];
  try {
    process.env.CTM_RELATED_SITES = '0';
    const on = await createDshWorker();
    process.env.CTM_RELATED_SITES = '1';
    const onWithRelated = await createDshWorker();
    process.env.CTM_RELATED_SITES = '0';
    process.env.CTM_PROBE_DOOR = '0';
    const off = await createDshWorker();
    return { on, onWithRelated, off };
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

test('a dsh worker create reaches deps.createSession as an ACP launch: worker token, brief as first prompt, no argv', async () => {
  const { on, onWithRelated, off } = await withPinnedDoorEnv();
  const { result, row, createOptions, calls, dataDir } = on;

  assert.equal(calls.createSession, 1);
  assert.equal(calls.mintWorkerToken, 1, 'a dsh worker is budgeted exactly like any other worker');

  // No argv at all: the child is started from the resolved launch env and spoken to over ACP.
  assert.equal(createOptions.cmd, 'dsh');
  assert.deepEqual(createOptions.args, []);
  assert.equal(createOptions.agentType, 'dsh', 'the structured-session dispatcher routes on agentType');

  // The worker's OWN proxy credential travels as the launch env (never the lead route patch token).
  assert.equal(createOptions.env.CTM_WORKER_AGENT, 'dsh');
  assert.equal(createOptions.env.ANTHROPIC_AUTH_TOKEN, 'ctmw_' + 'b'.repeat(32));
  assert.equal(createOptions.env.CTM_WORKER_TOKEN, 'ctmw_' + 'b'.repeat(32));
  assert.equal(createOptions.env.DSH_PERMISSION_MODE, 'workspace-write');

  // The ACP start params: the brief as the FIRST PROMPT, the routed pick, the report path, the MCP set.
  assert.ok(createOptions.acp && typeof createOptions.acp === 'object');
  assert.equal(typeof createOptions.acp.prompt, 'string');
  assert.match(createOptions.acp.prompt, /brief\.md/);
  assert.equal(createOptions.acp.briefPath, row && JSON.parse(row.launch_json).renderedBriefPath);
  assert.equal(createOptions.acp.reportPath, path.join(dataDir, 'worker-reports', `${result.ctm_session_id}.md`));
  assert.match(createOptions.acp.reportPath, /worker-reports[\\/].+\.md$/);
  assert.equal(createOptions.acp.routeAlias, 'dsh-route');
  assert.equal(createOptions.acp.model, 'vendor/model-a');
  // The probe door is ON by default, and a dsh worker mounts no MCP servers of its own, so the
  // ACP map is EXACTLY the one ctm-probe entry — the shim on the pinned node path, the capability FILE
  // on its argv (never the token bytes) under this run's data dir, this CTM's own port.
  assert.deepEqual(createOptions.acp.mcpServers, {
    'ctm-probe': {
      name: 'ctm-probe',
      command: process.execPath,
      args: [
        probeShimPathFor(REPO_ROOT),
        '--token-file',
        path.join(getDataDir(), 'lane-probe', 'tokens', result.ctm_session_id),
        '--port',
        '3456',
      ],
      env: [],
    },
  });
  // With CTM_PROBE_DOOR=0 nothing is mounted at all — the ACP map from before the probe door, exactly.
  assert.deepEqual(off.createOptions.acp.mcpServers, {});
  // With CTM_RELATED_SITES on (the default) the shim argv gains EXACTLY one trailing arg.
  assert.deepEqual(onWithRelated.createOptions.acp.mcpServers['ctm-probe'].args, [
    probeShimPathFor(REPO_ROOT),
    '--token-file',
    path.join(getDataDir(), 'lane-probe', 'tokens', onWithRelated.result.ctm_session_id),
    '--port',
    '3456',
    '--related-sites',
  ]);
  assert.equal(createOptions.acp.permissionMode, 'workspace-write');

  // The caller-facing result and the durable launch recipe both name the dsh harness.
  assert.equal(result.agent, 'dsh');
  assert.equal(result.harness, 'dsh-acp');
  assert.equal(result.worker_profile, 'implementation');
  const recipe = JSON.parse(row.launch_json);
  assert.equal(recipe.agent, 'dsh');
  assert.equal(recipe.harness, 'dsh-acp');
  assert.equal(recipe.workerProfile, 'implementation');
  assert.equal(recipe.model, 'vendor/model-a');
  assert.equal(recipe.route, 'dsh-route');
});

test('a dsh review worker launches read-only and its launch env carries no CTM API address', async () => {
  const { createOptions, result } = await createDshWorker({ workerProfile: 'review', briefOptions: { ownsFiles: false } });
  assert.equal(result.worker_profile, 'review');
  assert.equal(createOptions.acp.permissionMode, 'read-only');
  assert.equal(createOptions.env.DSH_PERMISSION_MODE, 'read-only');
  // The launch env a dsh worker leaves CTM with names the agent mark and the credential and
  // NOTHING else -- no CTM API address, no inherited runtime token.
  for (const key of ['MEMDA_API_TOKEN', 'MEMDA_CTM_TOKEN', 'CTM_TOKEN', 'CTM_API_TOKEN', 'CTM_API_BASE_URL', 'MEMDA_CTM_API_BASE_URL', 'CTM_API_URL']) {
    assert.equal(Object.hasOwn(createOptions.env, key), false, `${key} must not reach a dsh worker`);
  }
});

test('a finished dsh worker reports from the runtime final text via the EXISTING final_result source', async () => {
  const { session, result } = await createDshWorker();
  const id = result.ctm_session_id;

  // lib/session-create/dsh-session.js publishes the accumulated last assistant text on the live
  // session as a non-enumerable `_dshFinalText` accessor (its runtime accumulates it per
  // agent_message_chunk). Mirror that accessor here -- delegate-worker reads it, never invents one.
  let text = '';
  Object.defineProperty(session, '_dshFinalText', {
    get: () => text, enumerable: false, configurable: true,
  });
  text = 'WORKER REPORT\n\n- did the thing at `src/example.js:12`';

  // A dsh worker is not a PTY worker: its progress-guard observer never sees a byte of CLI
  // output, so its own finalText stays empty and the report is read from the ACP runtime's text.
  assert.equal(session._workerTurnCounter ? (session._workerTurnCounter.finalText || '') : '', '');

  session._exitCode = 0;
  const status = delegateWorker.getWorkerStatus(id, { now: () => Date.now() });
  assert.equal(status.status, 'exited');
  assert.equal(status.harness, 'dsh-acp');
  assert.equal(status.report_source, 'final_result');
  assert.equal(status.report_text, 'WORKER REPORT\n\n- did the thing at `src/example.js:12`');
  assert.equal(status.final_result, 'WORKER REPORT\n\n- did the thing at `src/example.js:12`');
  assert.equal(status.report_citation_rows, 1);
  assert.equal(status.worker_profile, 'implementation');
});

test('a dsh worker with no accumulated text yet reports starting, not a phantom report', async () => {
  const { session, result } = await createDshWorker();
  Object.defineProperty(session, '_dshFinalText', { get: () => '', enumerable: false, configurable: true });
  const status = delegateWorker.getWorkerStatus(result.ctm_session_id, { now: () => Date.now() });
  assert.equal(status.status, 'starting');
  assert.equal(status.report_source, null);
  assert.equal(status.harness, 'dsh-acp');
});
