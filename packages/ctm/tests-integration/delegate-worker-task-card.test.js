'use strict';

// CTM half:
// The lead's task card is re-checked in CTM, stored on
// launch_json.task (create) / runtime_json.resumeTask (resume), echoed in the create result,
// and a malformed card refuses with task_invalid (400) before any token, worker row or
// process exists.
//
// Fixture pattern: `delegate-worker-route-servability.test.js` drives createWorkerSession with
// a fully stubbed launcher (`delegate-worker-mcp-servers.test.js`
// only exercises resolveNamedMcpServers -- it never reaches createWorkerSession); the resume
// fixture mirrors `delegate-worker-status-truth.test.js`'s continuation fixture.
//
// Everything lives under a per-test temp dir, never in-tree.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const delegateWorker = require('../lib/session-create/delegate-worker');
const { createWorkerContinuation } = require('../lib/session-create/worker-continuation');
const { checkTaskCard, TASK_CLASSES, TASK_SIZES, TASK_RISKS } = require('../lib/session-create/task-card');
const { DelegateError } = delegateWorker;

const LEAD = 'lead-ctm-id';

// ---------------------------------------------------------------------------
// Create-path fixture: a stubbed launcher so no real process/token/row is produced.
// ---------------------------------------------------------------------------
function makeDeps({ providers = [] } = {}) {
  const calls = {
    isRunning: 0, start: 0, waitForHealth: 0, pushRoutesNow: 0,
    probeRoute: 0, mintWorkerToken: 0, createSession: 0,
  };
  const deps = {
    getDataDir: () => os.tmpdir(),
    oauthProxyPort: () => 3459,
    findProjectConfig: () => ({ data: {} }),
    homedir: () => os.tmpdir(),
    listProviders: async () => providers,
    oauthProxySupervisor: {
      isRunning: () => { calls.isRunning += 1; return true; },
      start: () => { calls.start += 1; return { ok: true }; },
      waitForHealth: async () => { calls.waitForHealth += 1; return true; },
      pushRoutesNow: async () => { calls.pushRoutesNow += 1; },
      probeRoute: async () => { calls.probeRoute += 1; return { reachable: true }; },
      mintWorkerToken: async () => { calls.mintWorkerToken += 1; return 'ctmw_' + '1'.repeat(32); },
      revokeToken: async () => {},
    },
    createSession: async () => { calls.createSession += 1; return { id: 'x' }; },
    getSession: (id) => (id === LEAD ? { id: LEAD, cwd: os.tmpdir() } : null),
    dbModule: {},
  };
  return { deps, calls };
}

async function withTempBrief(fn, { filesOwned = true } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-task-card-'));
  const briefPath = path.join(cwd, 'brief.md');
  fs.writeFileSync(briefPath, filesOwned
    ? '# brief\n\n## Files owned\n\n- `src/example.js`\n'
    : '# brief\n\nRead and analyze only.\n');
  try {
    return await fn({ cwd, briefPath });
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

// A deps object that reaches createSession, capturing the worker row the launch recipe builds.
function launchDeps({ cwd, providers }) {
  const { deps, calls } = makeDeps({ providers });
  const capture = { row: null };
  deps.getDataDir = () => path.join(os.tmpdir(), 'ctm-task-card-data');
  deps.createSession = async (options) => {
    calls.createSession += 1;
    capture.row = options.workerRow;
    return { id: options.id, _startupPersistence: Promise.resolve(true) };
  };
  deps.getSession = (id) => (id === LEAD ? { id: LEAD, cwd } : capture.row ? { id, cwd } : null);
  deps.dbModule = { getWorkerSession: () => capture.row };
  deps.captureWorkerProgress = async () => ({
    scope: 'workspace', atMs: 1, filesChanged: 0, linesAdded: 0, linesRemoved: 0,
    untrackedFiles: 0, fingerprint: 'baseline', error: '', partial: false,
  });
  deps.resolveWorkerLaunchParams = () => ({ cmd: 'claude', args: [], env: {} });
  return { deps, calls, capture };
}

const ROUTE = [{
  id: 'task-card-route', enabled: true, routable: true,
  upstream_apis: ['anthropic-messages'], base_url: '', worker_capabilities: [],
}];

// ---------------------------------------------------------------------------
// Unit: checkTaskCard defaults and each invalid shape (nothing is launched here).
// ---------------------------------------------------------------------------
test('checkTaskCard: absent card defaults class from the profile, everything else empty', () => {
  assert.deepEqual(checkTaskCard(undefined, { workerProfile: 'implementation' }),
    { class: 'implement', size: null, risk: null, files: [], summary: '' });
  assert.deepEqual(checkTaskCard(null, { workerProfile: 'review' }),
    { class: 'explore', size: null, risk: null, files: [], summary: '' });
  // An unknown/absent profile behaves as "not review".
  assert.equal(checkTaskCard(undefined, {}).class, 'implement');
});

test('checkTaskCard: a valid card is normalised and control characters stripped from summary', () => {
  const card = checkTaskCard({
    class: 'debug', size: 'M', risk: 'low', files: ['lib/a.js', 'x/y/z.js'],
    summary: 'fix\u0000the\u001fbang\u007f',
  }, { workerProfile: 'implementation' });
  assert.deepEqual(card, { class: 'debug', size: 'M', risk: 'low', files: ['lib/a.js', 'x/y/z.js'], summary: 'fixthebang' });
});

test('checkTaskCard: every invalid shape throws task_invalid 400', () => {
  const cases = [
    [{ class: 'x', size: null, risk: null }, /task\.class/],
    [{ class: 'implement', size: 'XL', risk: null }, /task\.size/],
    [{ class: 'implement', size: null, risk: 'medium' }, /task\.risk/],
    [{ class: 'implement', files: 'lib/a.js' }, /task\.files/],
    [{ class: 'implement', files: Array.from({ length: 33 }, (_, i) => `f${i}.js`) }, /task\.files/],
    [{ class: 'implement', files: [42] }, /task\.files/],
    [{ class: 'implement', files: [`/${'a'.repeat(520)}`] }, /task\.files/],
    [{ class: 'implement', files: ['/abs/x.js'] }, /task\.files/],
    [{ class: 'implement', files: ['a/../b.js'] }, /task\.files/],
    [{ class: 'implement', summary: 42 }, /task\.summary/],
    [{ class: 'implement', summary: 'x'.repeat(121) }, /task\.summary/],
    ['not-an-object', /task: must be an object/],
  ];
  for (const [task, pattern] of cases) {
    assert.throws(() => checkTaskCard(task, { workerProfile: 'implementation' }), (error) => {
      assert.ok(error instanceof DelegateError, `expected DelegateError for ${JSON.stringify(task)}`);
      assert.equal(error.code, 'task_invalid');
      assert.equal(error.status, 400);
      assert.match(error.message, pattern);
      return true;
    }, JSON.stringify(task));
  }
  // Enums are exported for callers/tests that want to build a valid card.
  assert.deepEqual(TASK_CLASSES, ['implement', 'test-fix', 'debug', 'explore', 'review', 'census', 'docs', 'measure']);
  assert.deepEqual(TASK_SIZES, ['S', 'M', 'L']);
  assert.deepEqual(TASK_RISKS, ['low', 'high']);
});

// ---------------------------------------------------------------------------
// A valid card lands on launch_json.task and is echoed in the result.
// (b) no task -> profile default. (d) routeDecision on every launch.
// ---------------------------------------------------------------------------
test('create: a valid task card reaches launch_json.task and the result', async () => {
  await withTempBrief(async ({ cwd, briefPath }) => {
    const { deps, calls, capture } = launchDeps({ cwd, providers: ROUTE });
    delegateWorker.configure(deps);
    const result = await delegateWorker.createWorkerSession({
      cwd, briefPath, agent: 'claude', route: 'task-card-route', model: 'vendor/model-a',
      workerProfile: 'implementation', parentAgentSessionId: LEAD,
      task: { class: 'debug', size: 'M', risk: 'low', files: ['lib/a.js'], summary: 'x' },
    });
    const recipe = JSON.parse(capture.row.launch_json);
    assert.equal(recipe.task.class, 'debug');
    assert.equal(recipe.task.size, 'M');
    assert.equal(recipe.task.risk, 'low');
    assert.deepEqual(recipe.task.files, ['lib/a.js']);
    assert.equal(recipe.task.summary, 'x');
    assert.equal(result.task.class, 'debug');
    assert.equal(calls.createSession, 1);
  });
});

test('create: no task card yields the profile default (implementation -> implement, review -> explore)', async () => {
  await withTempBrief(async ({ cwd, briefPath }) => {
    const { deps, capture } = launchDeps({ cwd, providers: ROUTE });
    delegateWorker.configure(deps);
    const result = await delegateWorker.createWorkerSession({
      cwd, briefPath, agent: 'claude', route: 'task-card-route', model: 'vendor/model-a',
      workerProfile: 'implementation', parentAgentSessionId: LEAD,
    });
    assert.equal(JSON.parse(capture.row.launch_json).task.class, 'implement');
    assert.equal(result.task.class, 'implement');
  }, { filesOwned: true });

  await withTempBrief(async ({ cwd, briefPath }) => {
    const { deps, capture } = launchDeps({ cwd, providers: ROUTE });
    delegateWorker.configure(deps);
    const result = await delegateWorker.createWorkerSession({
      cwd, briefPath, agent: 'claude', route: 'task-card-route', model: 'vendor/model-a',
      workerProfile: 'review', parentAgentSessionId: LEAD,
    });
    assert.equal(JSON.parse(capture.row.launch_json).task.class, 'explore');
    assert.equal(result.task.class, 'explore');
  }, { filesOwned: false });
});

test('create: routeDecision records override vs champion on every launch', async () => {
  await withTempBrief(async ({ cwd, briefPath }) => {
    const { deps, capture } = launchDeps({ cwd, providers: ROUTE });
    delegateWorker.configure(deps);
    await delegateWorker.createWorkerSession({
      cwd, briefPath, agent: 'claude', route: 'task-card-route', model: 'vendor/model-a',
      workerProfile: 'implementation', parentAgentSessionId: LEAD,
      routeSource: 'explicit', routeReason: 'need opus',
    });
    assert.deepEqual(JSON.parse(capture.row.launch_json).routeDecision, { source: 'override', reason: 'need opus' });
  });

  await withTempBrief(async ({ cwd, briefPath }) => {
    const { deps, capture } = launchDeps({ cwd, providers: ROUTE });
    delegateWorker.configure(deps);
    await delegateWorker.createWorkerSession({
      cwd, briefPath, agent: 'claude', route: 'task-card-route', model: 'vendor/model-a',
      workerProfile: 'implementation', parentAgentSessionId: LEAD,
    });
    assert.deepEqual(JSON.parse(capture.row.launch_json).routeDecision, { source: 'champion', reason: '' });
  });
});

// ---------------------------------------------------------------------------
// The champion
// Memda forwarded and the basis the gate verified land on launch_json.routeDecision. A launch that
// forwarded neither (a champion call, or an older Memda) keeps the earlier record byte-for-byte.
// ---------------------------------------------------------------------------
test('create: routeDecision stores the champion and the verified basis', async () => {
  // A based override -- champion + basis + basis_ref, and the owner's words are NEVER copied
  // (`ownerWords` is not an option createWorkerSession accepts: the route forwards the basis, never the
  //  quote, so this also pins that a future implementation cannot quietly start storing it).
  await withTempBrief(async ({ cwd, briefPath }) => {
    const { deps, capture } = launchDeps({ cwd, providers: ROUTE });
    delegateWorker.configure(deps);
    await delegateWorker.createWorkerSession({
      cwd, briefPath, agent: 'claude', route: 'task-card-route', model: 'vendor/model-a',
      workerProfile: 'implementation', parentAgentSessionId: LEAD,
      routeSource: 'explicit', routeReason: 'owner asked for this one', ownerWords: 'use sonnet for this one',
      championRoute: 'champ-route', championModel: 'champ-model',
      routeBasis: { basis: 'owner_words', basis_ref: 'row-42' },
    });
    const launchJson = capture.row.launch_json;
    assert.deepEqual(JSON.parse(launchJson).routeDecision, {
      source: 'override',
      reason: 'owner asked for this one',
      champion: { route: 'champ-route', model: 'champ-model' },
      basis: 'owner_words',
      basis_ref: 'row-42',
    });
    assert.equal(launchJson.includes('use sonnet'), false, "the owner's own words are never stored");
  });

  // An explicit pair EQUAL to the champion -- the champion is recorded, no basis invented.
  await withTempBrief(async ({ cwd, briefPath }) => {
    const { deps, capture } = launchDeps({ cwd, providers: ROUTE });
    delegateWorker.configure(deps);
    await delegateWorker.createWorkerSession({
      cwd, briefPath, agent: 'claude', route: 'task-card-route', model: 'vendor/model-a',
      workerProfile: 'implementation', parentAgentSessionId: LEAD,
      routeSource: 'explicit', routeReason: 'same as the pick',
      championRoute: 'task-card-route', championModel: 'vendor/model-a',
      routeBasis: null,
    });
    assert.deepEqual(JSON.parse(capture.row.launch_json).routeDecision, {
      source: 'override', reason: 'same as the pick', champion: { route: 'task-card-route', model: 'vendor/model-a' },
    });
  });

  // A native champion has no route at all, and either half is enough to record the champion.
  await withTempBrief(async ({ cwd, briefPath }) => {
    const { deps, capture } = launchDeps({ cwd, providers: ROUTE });
    delegateWorker.configure(deps);
    await delegateWorker.createWorkerSession({
      cwd, briefPath, agent: 'claude', route: 'task-card-route', model: 'vendor/model-a',
      workerProfile: 'implementation', parentAgentSessionId: LEAD,
      routeSource: 'explicit', routeReason: 'champion cannot be served',
      championRoute: '', championModel: 'sonnet',
      routeBasis: { basis: 'champion_unservable', basis_ref: null },
    });
    assert.deepEqual(JSON.parse(capture.row.launch_json).routeDecision, {
      source: 'override',
      reason: 'champion cannot be served',
      champion: { route: '', model: 'sonnet' },
      basis: 'champion_unservable',
      basis_ref: null,
    });
  });
});

// ---------------------------------------------------------------------------
// Every invalid card refuses with task_invalid 400, launching nothing.
// ---------------------------------------------------------------------------
test('create: an invalid task card refuses with task_invalid and launches nothing', async () => {
  const invalidCards = [
    { class: 'x' },
    { class: 'implement', size: 'XL' },
    { class: 'implement', risk: 'medium' },
    { class: 'implement', files: 'lib/a.js' },
    { class: 'implement', files: Array.from({ length: 33 }, (_, i) => `f${i}.js`) },
    { class: 'implement', files: [42] },
    { class: 'implement', files: ['/abs/x.js'] },
    { class: 'implement', files: ['a/../b.js'] },
    { class: 'implement', summary: 'x'.repeat(121) },
    { class: 'implement', summary: 42 },
    'nope',
  ];
  for (const task of invalidCards) {
    await withTempBrief(async ({ cwd, briefPath }) => {
      const { deps, calls, capture } = launchDeps({ cwd, providers: ROUTE });
      delegateWorker.configure(deps);
      await assert.rejects(
        () => delegateWorker.createWorkerSession({
          cwd, briefPath, agent: 'claude', route: 'task-card-route', model: 'vendor/model-a',
          workerProfile: 'implementation', parentAgentSessionId: LEAD, task,
        }),
        (error) => {
          assert.ok(error instanceof DelegateError, JSON.stringify(task));
          assert.equal(error.code, 'task_invalid', JSON.stringify(task));
          assert.equal(error.status, 400, JSON.stringify(task));
          return true;
        },
      );
      assert.equal(calls.mintWorkerToken, 0, 'no token minted');
      assert.equal(calls.createSession, 0, 'no process created');
      assert.equal(calls.isRunning, 0, 'no proxy work started');
      assert.equal(capture.row, null, 'no worker_sessions row');
    });
  }
});

// ---------------------------------------------------------------------------
// (resume): a resume carrying a card stores it; a malformed one refuses, starting nothing.
// ---------------------------------------------------------------------------
function resumeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-task-card-resume-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const id = crypto.randomUUID();
  const transcript = path.join(dir, 'provider.jsonl');
  fs.writeFileSync(transcript, '{}\n');
  let session = { _exitCode: 1, _exited: true };
  let createSessionCalls = 0;
  const tokenOptions = [];
  let row = {
    ctm_session_id: id, generation: 1, agent: 'claude', route_alias: 'glm-route', model: 'glm-model',
    parent_ctm_session_id: 'lead-ctm-id', terminal_at: '2026-10-01T00:00:00.000Z', terminal_status: 'failed',
    report_path: path.join(dir, 'worker-reports', `${id}.md`),
    launch_json: JSON.stringify({
      cwd: dir, agent: 'claude', harness: 'claude-code', workerProfile: 'implementation',
      route: 'glm-route', model: 'glm-model', briefPath: path.join(dir, 'brief.md'),
      originalBriefSha256: 'original-hash', renderedBriefSha256: 'rendered-hash',
      renderedBriefPath: path.join(dir, 'brief.md'),
      capabilityBasis: 'route-default-v1',
    }),
    runtime_json: JSON.stringify({ generation: 1 }),
  };
  const dbModule = {
    getWorkerSession: (workerId) => (workerId === id ? row : null),
    getAgentSessionByCtmId: () => ({ jsonl_path: transcript, agent_session_id: 'provider-session', provider: 'claude', title: 'worker title' }),
    updateWorkerSession: (_id, patch) => { row = { ...row, ...patch }; return true; },
  };
  const continuation = createWorkerContinuation({
    getDeps: () => ({
      dbModule, getSession: (sessId) => (sessId === id ? session : sessId === 'lead-ctm-id' ? { id: 'lead-ctm-id', cwd: dir } : null),
      findProjectConfig: () => ({ data: {} }),
      oauthProxySupervisor: {
        isRunning: () => true,
        mintWorkerToken: async (options) => { tokenOptions.push(options); return 'fresh-token'; },
        revokeWorkerToken: async () => {},
      },
      oauthProxyPort: () => 3999,
      resolveTranscriptSource: async () => ({ state: 'plain' }),
      readTranscriptHead: async () => '{}',
      createSession: async (options) => { createSessionCalls += 1; session = { id, ...options }; return session; },
    }),
    admission: { admit: () => ({ ok: true }) },
    helpers: {
      resolveParent: (deps, parentInput) => (parentInput === 'lead-ctm-id'
        ? { parent_ctm_session_id: 'lead-ctm-id', parent_resolution: 'live' }
        : { parent_ctm_session_id: '', parent_resolution: 'unresolved' }),
      resolveRoute: async ({ route, model }) => ({ alias: route, model, baseUrl: 'http://local-proxy.invalid', workerCapabilities: [] }),
      waitForProxyHealth: async () => true, pushRoutesIfNeeded: async () => {}, probeUpstream: async () => {},
      reportPathForSession: () => row.report_path,
      lastMessagePathForSession: () => path.join(dir, 'worker-reports', `${id}.last.md`),
      resolveWorkerLaunchParams: () => ({ cmd: 'claude', args: [], env: {} }),
      tokenTtlMs: 600000, // a stub TTL above the tier hang guard: no wait in this file depends on it
    },
  });
  return { continuation, id, getRow: () => row, tokenOptions, calls: () => ({ createSessionCalls }) };
}

test('resume: a valid task card is stored under runtime_json.resumeTask', async (t) => {
  const fixture = resumeFixture(t);
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: 'task-card-ok', parentAgentSessionId: 'lead-ctm-id',
    task: { class: 'test-fix', size: 'S', risk: 'high', files: ['tests/x.test.js'], summary: 'add a case' },
  });
  assert.equal(result.accepted, true);
  const runtime = JSON.parse(fixture.getRow().runtime_json);
  assert.deepEqual(runtime.resumeTask, {
    generation: 2,
    task: { class: 'test-fix', size: 'S', risk: 'high', files: ['tests/x.test.js'], summary: 'add a case' },
  });
  assert.equal(fixture.calls().createSessionCalls, 1);
});

test('resume: an invalid task card refuses with task_invalid and starts nothing', async (t) => {
  const fixture = resumeFixture(t);
  await assert.rejects(
    () => fixture.continuation.resumeWorkerSession(fixture.id, {
      message: 'continue', clientMessageId: 'task-card-bad', parentAgentSessionId: 'lead-ctm-id',
      task: { class: 'nope' },
    }),
    (error) => {
      assert.ok(error instanceof DelegateError);
      assert.equal(error.code, 'task_invalid');
      assert.equal(error.status, 400);
      return true;
    },
  );
  assert.equal(fixture.tokenOptions.length, 0, 'no token minted');
  assert.equal(fixture.calls().createSessionCalls, 0, 'no process created');
  assert.equal(Object.hasOwn(JSON.parse(fixture.getRow().runtime_json), 'resumeTask'), false);
});

test('resume: a resume without a card stores no resumeTask', async (t) => {
  const fixture = resumeFixture(t);
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    message: 'continue', clientMessageId: 'task-card-none', parentAgentSessionId: 'lead-ctm-id',
  });
  assert.equal(result.accepted, true);
  assert.equal(Object.hasOwn(JSON.parse(fixture.getRow().runtime_json), 'resumeTask'), false);
});
