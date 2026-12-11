'use strict';
const S = require('../state');
const prouteRow = require('../parts/01-route-row');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const FAKE_DSH_BIN = '/opt/claude-tools/lib/node_modules/@deepseek-ai/dsh/bin/dsh';
const ROUTE_ALIAS = 'portkey-int-example-modal';
const MCP_FAKE_TOKEN = 'memda-token-fake-never-logged-42';



// --- suite 5: routed model access ------------------------------

S.describe('routed dsh model access', () => {
  // A routed create runs the REAL create path and the REAL runtime over the fake child, with only
  // the supervisor/readiness/route-feed fakes injected — so the patch, the argv and the env the child
  // would really see are all exercised (no real proxy, no real port, no real dsh).
  function routedHarness(t, { routes = [prouteRow.routeRow()], routeAlias = null } = {}) {
    const runtime = prouteRow.harness(t);
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-route-'));
    S._harnessDirs.push(dataDir);
    const route = prouteRow.fakeRouteDeps({ routes, getDataDir: () => dataDir });
    const calls = { setSession: [], upserts: [], frames: [], created: [], startupTasks: [] };
    const deps = {
      dshRuntime: runtime.runtime,
      dshRouteDeps: route.deps,
      getDataDir: () => dataDir,
      linkSession: () => {},
      // Everything a user's shell might still export: the routed child must see NONE of it.
      buildLaunchEnv: () => ({
        DSH_PERMISSION_MODE: 'workspace-write',
        DEEPSEEK_API_KEY: ['sk', 'deepseek', 'must', 'not', 'reach', 'the', 'child'].join('-') /* fake, assembled so the source has no key-shaped literal */,
        ANTHROPIC_API_KEY: ['sk', 'anthropic', 'must', 'not', 'reach', 'the', 'child'].join('-'),
        ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
        ANTHROPIC_OAUTH_TOKEN: 'oauth-must-not-reach-the-child',
      }),
      normalizeAgentType: require('../../../lib/agent-capabilities').normalizeAgentType,
      detectAgentType: require('../../../lib/agent-capabilities').detectAgentType,
      now: () => 1700000000000,
      setSessionAttentionFields: () => {},
      setSession: (id, session) => calls.setSession.push({ id, session }),
      setupQueueForSession: () => {},
      telemetry: { track: () => {} },
      detachOwnerMutation: (_label, fn) => fn(),
      dbModule: { upsertSession: (id, row) => calls.upserts.push({ id, row }) },
      hostname: 'test-host',
      sendCreated: (ws, session, opts) => calls.created.push({ ws, session, opts }),
      broadcastSessionList: () => {},
      logError: () => {},
      wsSend: (ws, payload) => calls.frames.push(JSON.parse(payload)),
      addStartupTaskWithRetry: (label, args) => { calls.startupTasks.push({ label, args }); },
    };
    S.dshSession.configure(() => deps);
    const create = () => S.dshSession.createDshSession({
      agentType: 'dsh', cwd: '/tmp/ws', id: 'r-1',
      launchParams: { cmd: 'dsh', title: 'DeepSeek Harness: /tmp/ws' },
      msg: { cmd: 'dsh', ...(routeAlias ? { routeAlias } : {}) },
      ws: { readyState: 1 },
    });
    return { runtime, route, calls, dataDir, create };
  }

  S.test('the patch declares the provider, holds no secret, and is mode 0600', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-patch-'));
    S._harnessDirs.push(dataDir);
    const route = prouteRow.fakeRouteDeps({ getDataDir: () => dataDir });
    const result = await S.dshRoutePatch.prepareDshRoute({ ctmSessionId: 'p-1', deps: route.deps });
    assert.equal(result.ok, true);
    assert.equal(result.alias, ROUTE_ALIAS);
    assert.equal(result.model, 'deepseek-v4p1-flash');
    assert.equal(result.token, S.ROUTE_TOKEN);
    assert.deepEqual(result.env, { ANTHROPIC_AUTH_TOKEN: S.ROUTE_TOKEN });

    const patchPath = path.join(dataDir, 'dsh', 'patches', 'p-1.yml');
    assert.equal(result.patchPath, patchPath);
    const text = fs.readFileSync(patchPath, 'utf8');
    assert.equal(text.includes(S.ROUTE_TOKEN), false, 'the patch never carries the token');
    assert.equal(/api[_-]?key/i.test(text), false, 'the patch never carries a key');
    assert.equal(/authorization|bearer/i.test(text), false, 'the patch never carries a credential header');
    assert.equal(fs.statSync(patchPath).mode & 0o777, 0o600);
    assert.match(text, /^- id: llm-pi-ai\n/);
    assert.match(text, /baseURL: 'http:\/\/127\.0\.0\.1:4599\/r\/portkey-int-example-modal'/);
    assert.match(text, /- id: 'deepseek-v4p1-flash'/);
    assert.match(text, /contextWindow: 131072/);
    assert.match(text, /input: \[text, image\]/);
    assert.match(text, /reasoningEfforts: \{ off: null, low: low, high: medium, max: xhigh \}/);
    assert.match(text, /- id: acp\n  config: \{ provider: anthropic, model: 'deepseek-v4p1-flash' \}\n$/);

    // the token is a routed-primary lead token for the anthropic-messages face's harness `claude-code`, bound to the exact
    // deployment fact revision — the same registration shape a routed Claude lead uses.
    assert.equal(route.calls.registered.length, 1);
    assert.equal(route.calls.registered[0].ctmSessionId, 'p-1');
    assert.equal(route.calls.registered[0].purpose, 'routed-primary');
    assert.equal(route.calls.registered[0].harness, 'claude-code');
    assert.equal(route.calls.registered[0].processGeneration, 1);
    assert.deepEqual(route.calls.registered[0].bindings, [{
      alias: ROUTE_ALIAS, wireModelId: 'deepseek-v4p1-flash', harness: 'claude-code', metadataRevision: S.ROUTE_FACTS,
    }]);
    assert.deepEqual(route.calls.pushed, [ROUTE_ALIAS]);
    assert.equal(route.calls.probed.length, 1);
    assert.equal(route.calls.probed[0].alias, ROUTE_ALIAS);
  });

  S.test('release revokes the token and never unlinks the patch', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-release-'));
    S._harnessDirs.push(dataDir);
    const route = prouteRow.fakeRouteDeps({ getDataDir: () => dataDir });
    const result = await S.dshRoutePatch.prepareDshRoute({ ctmSessionId: 'p-2', deps: route.deps });
    assert.deepEqual(await S.dshRoutePatch.releaseDshRoute({ ctmSessionId: 'p-2', token: result.token, deps: route.deps }), { ok: true, revoked: true });
    assert.deepEqual(route.calls.revoked, [S.ROUTE_TOKEN]);
    assert.equal(fs.existsSync(result.patchPath), true);
    // No token at all is a no-op, not a revoke of `undefined`.
    assert.deepEqual(await S.dshRoutePatch.releaseDshRoute({ ctmSessionId: 'p-2', token: null, deps: route.deps }), { ok: true, revoked: false });
    assert.deepEqual(route.calls.revoked, [S.ROUTE_TOKEN]);
  });

  S.test('an absent routeAlias defaults to the first DeepSeek Portkey route serving anthropic-messages', () => {
    const rows = [
      prouteRow.routeRow({ id: 'anthropic-oauth-direct', model_deployments: [] }),
      prouteRow.routeRow({ id: 'other-portkey', model_deployments: [{
        protocol: 'anthropic-messages', wireModelId: 'glm-4-plus', factsRevision: 'c'.repeat(64), contextTokens: 8192, inputModalities: ['text'], reasoningLevels: [],
      }] }),
      prouteRow.routeRow({ id: 'plain-deepseek-route' }),
      prouteRow.routeRow({ id: ROUTE_ALIAS }),
    ];
    assert.equal(S.dshRoutePatch.selectDshRoute(rows, null).row.id, ROUTE_ALIAS, 'a Portkey DeepSeek route wins');
    assert.equal(S.dshRoutePatch.selectDshRoute(rows, 'plain-deepseek-route').row.id, 'plain-deepseek-route');
    assert.equal(S.dshRoutePatch.selectDshRoute(rows, 'nope').reason, 'dsh_route_unavailable');
    assert.equal(S.dshRoutePatch.selectDshRoute([rows[1]], null).reason, 'dsh_route_unavailable', 'a route with no DeepSeek model is not a default');
  });

  S.test('the routed child env carries only the token and the argv carries the patch', async (t) => {
    const h = routedHarness(t);
    assert.equal(await h.create(), true);
    assert.equal(h.calls.frames.length, 0);
    assert.equal(h.runtime.spawnCalls.length, 1);
    const { command, args, spawnOpts } = h.runtime.spawnCalls[0];
    assert.equal(command, FAKE_DSH_BIN);
    const patchPath = path.join(h.dataDir, 'dsh', 'patches', 'r-1.yml');
    assert.deepEqual(args, ['--profile', 'acp', '--patch', patchPath]);
    const env = spawnOpts.env;
    assert.deepEqual(Object.keys(env).sort(), ['ANTHROPIC_AUTH_TOKEN', 'DSH_PERMISSION_MODE']);
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, S.ROUTE_TOKEN);
    for (const key of S.DSH_ROUTE_ENV_KEYS) {
      assert.equal(Object.hasOwn(env, key), false, `${key} must not reach the routed child`);
    }
    assert.deepEqual([...S.DSH_ROUTE_ENV_KEYS], ['DEEPSEEK_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_OAUTH_TOKEN']);
    assert.ok(fs.existsSync(patchPath));
    await h.runtime.stop('r-1');
    assert.deepEqual(h.route.calls.revoked, [S.ROUTE_TOKEN]);
  });

  S.test('closing the session revokes the token exactly once and keeps the patch', async (t) => {
    const h = routedHarness(t);
    await h.create();
    const patchPath = path.join(h.dataDir, 'dsh', 'patches', 'r-1.yml');
    assert.ok(fs.existsSync(patchPath));
    const stopping = h.runtime.runtime.stop('r-1', { reason: 'user-close' });
    await prouteRow.settle();
    h.runtime.child.emit('close', 0, null);
    await stopping;
    await prouteRow.settle();
    assert.deepEqual(h.route.calls.revoked, [S.ROUTE_TOKEN]);
    assert.equal(fs.existsSync(patchPath), true, 'the patch is evidence and is never unlinked');
    // A stop on an already-stopped session revokes nothing more.
    await h.runtime.runtime.stop('r-1');
    await prouteRow.settle();
    assert.deepEqual(h.route.calls.revoked, [S.ROUTE_TOKEN]);
  });

  S.test('a child that dies on its own also revokes its token exactly once', async (t) => {
    const h = routedHarness(t);
    await h.create();
    h.runtime.child.emit('close', 137, null);
    await prouteRow.settle();
    assert.deepEqual(h.route.calls.revoked, [S.ROUTE_TOKEN]);
  });

  S.test('no route refuses the create with dsh_route_unavailable and never spawns', async (t) => {
    const h = routedHarness(t, { routes: [] });
    assert.equal(await h.create(), true);
    assert.equal(h.runtime.spawnCalls.length, 0);
    assert.equal(h.calls.setSession.length, 0);
    assert.equal(h.calls.upserts.length, 0);
    assert.deepEqual(h.calls.frames, [{
      type: 'error',
      id: 'r-1',
      code: 'dsh_route_unavailable',
      message: 'no route serves anthropic-messages with a DeepSeek model',
    }]);
  });

  S.test('a failed start releases the token it minted', async (t) => {
    const h = routedHarness(t);
    const original = h.runtime.runtime.start;
    let calls = 0;
    // The runtime refuses after the patch/token exist — exactly what a missing dsh binary does.
    h.runtime.runtime.start = async () => { calls += 1; return { ok: false, code: 'dsh_not_found', message: 'not on PATH' }; };
    try {
      assert.equal(await h.create(), true);
    } finally {
      h.runtime.runtime.start = original;
    }
    assert.equal(calls, 1);
    assert.deepEqual(h.route.calls.revoked, [S.ROUTE_TOKEN]);
    assert.deepEqual(h.calls.frames, [{ type: 'error', id: 'r-1', code: 'dsh_not_found', message: 'not on PATH' }]);
    assert.equal(h.calls.setSession.length, 0);
  });

  S.test('dsh-own-key keeps dsh on its own provider — no patch, no token, no strip', async (t) => {
    const h = routedHarness(t, { routeAlias: 'dsh-own-key' });
    assert.equal(await h.create(), true);
    assert.equal(h.runtime.spawnCalls.length, 1);
    const { args, spawnOpts } = h.runtime.spawnCalls[0];
    assert.deepEqual(args, ['--profile', 'acp']);
    assert.equal(Object.hasOwn(spawnOpts.env, 'ANTHROPIC_AUTH_TOKEN'), false);
    assert.equal(spawnOpts.env.DEEPSEEK_API_KEY, ['sk', 'deepseek', 'must', 'not', 'reach', 'the', 'child'].join('-'));
    assert.equal(fs.existsSync(path.join(h.dataDir, 'dsh')), false);
    assert.equal(h.route.calls.registered.length, 0);
    assert.deepEqual(h.route.calls.revoked, []);
  });

  S.test('the routed token is in-memory only — never enumerable on the session, never on the index row', async (t) => {
    const h = routedHarness(t);
    await h.create();
    const session = h.calls.setSession[0].session;
    assert.equal(session._dshRoute.token, S.ROUTE_TOKEN);
    assert.equal(session._dshRoute.alias, ROUTE_ALIAS);
    assert.equal(session._dshRoute.model, 'deepseek-v4p1-flash');
    assert.equal(Object.keys(session).includes('_dshRoute'), false);
    assert.equal(JSON.stringify(session).includes(S.ROUTE_TOKEN), false);
    assert.equal(JSON.stringify(h.calls.upserts[0].row).includes(S.ROUTE_TOKEN), false);
    // The index row carries the bridge's own model choice (the plain id from the harness's JSON-pair
    // `currentValue`), never the CTM-internal route alias or token.
    assert.equal(h.calls.upserts[0].row.model, 'deepseek-v4p1-flash');
    assert.equal(JSON.stringify(h.calls.upserts[0].row).includes(ROUTE_ALIAS), false);
  });
});

// --- suite 4: the boot sweep extraction -----------------------------

S.describe('structured session boot sweep', () => {
  function sweepHarness(sessions) {
    const stats = [];
    const reads = [];
    const appended = [];
    const instance = S.createStructuredSessionBootSweep({
      sessions,
      offthreadRead: async (opts) => {
        reads.push(opts.payload.path);
        return { entries: [{ type: 'turn_start', turnId: 't1' }] };
      },
      restoreInterruptionBreaker: {},
      findLastMemdaTurnTerminal: () => null,
      detectOpenMemdaTurn: () => ({ open: true, turnId: 't1', lastActivityAt: '2026-10-29T00:00:00.000Z' }),
      appendMemdaTurnTerminal: (session, turnId, data) => { appended.push({ session, turnId, data }); return { turnId }; },
      runtimeWorkRegistry: { retireTurnWithoutHydration: () => ({ persisted: null }) },
      statFilesOffThread: async (paths) => {
        stats.push(paths);
        return new Map(paths.map((p) => [p, { exists: true, mtimeMs: Date.now() }]));
      },
      maxSessions: 200,
      maxAgeMs: 7 * 24 * 60 * 60 * 1000,
      log: () => {},
      warn: () => {},
      error: () => {},
    });
    return { instance, stats, reads, appended };
  }

  S.test('runMemdaBootTurnSweep only considers type==="memda" sessions', async () => {
    const sessions = new Map([
      ['dsh-1', { id: 'dsh-1', type: 'dsh', transport: 'acp', jsonlPath: '/tmp/dsh.jsonl' }],
      ['memda-1', { id: 'memda-1', type: 'memda', jsonlPath: '/tmp/memda.jsonl' }],
    ]);
    const h = sweepHarness(sessions);
    await h.instance.runMemdaBootTurnSweep();
    assert.deepEqual(h.stats, [['/tmp/memda.jsonl']]);
    assert.deepEqual(h.reads, ['/tmp/memda.jsonl']);
    assert.equal(h.appended.length, 1);
    assert.equal(h.appended[0].session.id, 'memda-1');
    assert.equal(h.appended[0].data.status, 'interrupted_infra');
  });

  S.test('a session whose turn is still in flight is never closed', async () => {
    const sessions = new Map([
      ['memda-2', { id: 'memda-2', type: 'memda', jsonlPath: '/tmp/live.jsonl', abortController: {} }],
    ]);
    const h = sweepHarness(sessions);
    await h.instance.runMemdaBootTurnSweep();
    assert.deepEqual(h.appended, []);
  });
});

// --- suite 5: restore on attach ---------------------

S.describe('dsh restore on attach', () => {
  // The deps a create and a restore both need; the route feed is the same fake uses.
  function restoreHarness({ routes = [prouteRow.routeRow()], startResult = null } = {}) {
    const calls = { started: [], set: [], linked: [], broadcasts: 0, frames: [], logs: [], tasks: [], mcpResolves: [] };
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-restore-'));
    S._harnessDirs.push(dataDir);
    const route = prouteRow.fakeRouteDeps({ routes, getDataDir: () => dataDir });
    let mcpServersResult = {};
    let running = false;
    const runtime = {
      async start(args) {
        calls.started.push(args);
        if (!startResult || startResult.ok) running = true;
        return startResult || { ok: true, acpSessionId: 'acp-1', configOptions: S.GOLDEN.newSession.configOptions };
      },
      isRunning: () => running,
      setRunning: (value) => { running = value; },
      get: () => ({ pid: 777 }),
    };
    const deps = {
      dshRuntime: runtime,
      dshRouteDeps: route.deps,
      // step A: same injected resolver as the create harness (no ~/.claude.json read in tests).
      resolveMcpServers: async (spec) => { calls.mcpResolves.push(spec); return mcpServersResult; },
      getDataDir: () => dataDir,
      linkSession: (id, acpSessionId, jsonlPath) => calls.linked.push({ id, acpSessionId, jsonlPath }),
      buildLaunchEnv: () => ({ DSH_PERMISSION_MODE: 'workspace-write' }),
      normalizeAgentType: require('../../../lib/agent-capabilities').normalizeAgentType,
      detectAgentType: require('../../../lib/agent-capabilities').detectAgentType,
      now: () => 1700000000000,
      setSessionAttentionFields: () => {},
      setSession: (id, session) => calls.set.push({ id, session }),
      setupQueueForSession: () => {},
      telemetry: { track: () => {} },
      detachOwnerMutation: (_label, fn) => fn(),
      dbModule: { upsertSession: () => {} },
      hostname: 'test-host',
      sendCreated: () => {},
      broadcastSessionList: () => { calls.broadcasts += 1; },
      logError: (message) => calls.logs.push(message),
      wsSend: (ws, payload) => calls.frames.push({ ws, payload: JSON.parse(payload) }),
      addStartupTaskWithRetry: (label, args) => calls.tasks.push({ label, args }),
    };
    S.dshSession.configure(() => deps);
    const create = (msg = {}) => S.dshSession.createDshSession({
      agentType: 'dsh', cwd: '/tmp/ws', id: 'd-1',
      launchParams: { cmd: 'dsh', title: 'DeepSeek Harness: /tmp/ws' },
      msg: { cmd: 'dsh', ...msg }, ws: { readyState: 1 },
    });
    // A boot-built placeholder: the shape server.js's _createDeferredRestoreSession makes for a dsh
    // task (childless, `acp` transport transcript path, no process).
    const placeholder = ({ routeAlias = ROUTE_ALIAS } = {}) => {
      const client = { readyState: 1 };
      const session = {
        id: 'd-1', type: 'dsh', transport: 'acp', agentType: 'dsh', cwd: '/tmp/ws',
        title: 'DeepSeek Harness: /tmp/ws', label: 'DeepSeek Harness: /tmp/ws', clients: [client],
        agentSessionId: 'acp-1', model_id: null, _restoreDeferred: true,
        jsonlPath: path.join(dataDir, 'dsh-transcripts', 'acp-1.jsonl'),
        _restoreTask: {
          type: 'dsh', session_id: 'd-1', cwd: '/tmp/ws', label: 'DeepSeek Harness: /tmp/ws',
          args: [routeAlias], model_id: 'deepseek-v4p1-flash', chat_session_id: 'acp-1',
        },
      };
      return { session, client };
    };
    return { deps, calls, runtime, dataDir, route, create, placeholder, setMcpServers: (value) => { mcpServersResult = value; } };
  }

  S.test('create persists ONE dsh restore task — ACP id, routed pick, no token', async () => {
    const h = restoreHarness();
    await h.create();
    assert.equal(h.calls.tasks.length, 1);
    assert.equal(h.calls.tasks[0].label, 'dsh');
    assert.deepEqual(h.calls.tasks[0].args,
      ['d-1', 'DeepSeek Harness: /tmp/ws', 'dsh', [ROUTE_ALIAS], '/tmp/ws', 'deepseek-v4p1-flash', 'dsh', 'acp-1']);
    // The routed token exists only in memory: the durable row carries the alias and the model.
    assert.equal(JSON.stringify(h.calls.tasks).includes(S.ROUTE_TOKEN), false);
    assert.equal(JSON.stringify(h.calls.tasks).includes('ANTHROPIC_AUTH_TOKEN'), false);
  });

  S.test('a restore-driven create writes no second task row', async () => {
    const h = restoreHarness();
    await h.create({ _isRestore: true });
    assert.deepEqual(h.calls.tasks, []);
  });

  S.test('a restore resumes with the profile the durable startup task row recorded', async () => {
    const previousToken = process.env.MEMDA_API_TOKEN;
    process.env.MEMDA_API_TOKEN = MCP_FAKE_TOKEN;
    try {
      const h = restoreHarness();
      h.setMcpServers({
        'memda': {
          name: 'memda', command: '/opt/pinned-node/bin/node', args: ['/opt/memda/bin/memda-mcp-stdio.js'], env: {}, type: 'stdio',
        },
      });
      const { session } = h.placeholder();
      session._restoreTask.mcp_profile = 'full';
      assert.equal(await S.dshSession.restoreDshSession(session, { source: 'attach' }), true);
      assert.deepEqual(h.calls.mcpResolves, [{ profile: 'full', homeDir: '', cwd: '/tmp/ws', ctmSessionId: 'd-1' }]);
      assert.equal(h.calls.started.length, 1);
      assert.equal(h.calls.started[0].resumeAcpSessionId, 'acp-1');
      assert.deepEqual(h.calls.started[0].mcpServers, [{
        name: 'memda',
        command: '/opt/pinned-node/bin/node',
        args: ['/opt/memda/bin/memda-mcp-stdio.js'],
        env: [
          { name: 'CTM_SESSION_ID', value: 'd-1' },
          { name: 'MEMDA_API_TOKEN', value: MCP_FAKE_TOKEN },
        ],
      }]);
      // Same rule as the create path: the child's own env carries no MCP caller identity.
      assert.equal(Object.values(h.calls.started[0].env).includes(MCP_FAKE_TOKEN), false);
      assert.equal(h.calls.logs.join('\n').includes(MCP_FAKE_TOKEN), false);
    } finally {
      if (previousToken === undefined) delete process.env.MEMDA_API_TOKEN;
      else process.env.MEMDA_API_TOKEN = previousToken;
    }
  });

  S.test('restore RESUMES the stored ACP session and mints a FRESH token', async () => {
    const h = restoreHarness();
    const { session } = h.placeholder();
    assert.equal(await S.dshSession.restoreDshSession(session, { source: 'attach' }), true);
    assert.equal(h.calls.started.length, 1);
    const started = h.calls.started[0];
    assert.equal(started.ctmSessionId, 'd-1');
    assert.equal(started.resumeAcpSessionId, 'acp-1', 'session/resume, never a new ACP session');
    assert.equal(started.cwd, '/tmp/ws');
    assert.equal(started.env.ANTHROPIC_AUTH_TOKEN, S.ROUTE_TOKEN);
    assert.equal(typeof started.onStopped, 'function');
    assert.equal(h.route.calls.registered.length, 1, 'a fresh token was minted for this child');

    // The SAME object is mutated in place: same id, same clients array, live again.
    assert.equal(h.calls.set.length, 1);
    assert.equal(h.calls.set[0].session, session);
    assert.equal(session._restoreDeferred, false);
    assert.equal(session._exited, false);
    assert.equal(session._lifecycleState, 'live');
    assert.equal(session.transport, 'acp');
    assert.equal(session.agentSessionId, 'acp-1');
    assert.equal(session.jsonlPath, path.join(h.dataDir, 'dsh-transcripts', 'acp-1.jsonl'));
    assert.equal(typeof session._dshTranscript.appendUserPrompt, 'function');
    assert.equal(Object.isFrozen(session._acpProcess), true);
    assert.equal(session._acpProcess.acpSessionId, 'acp-1');
    assert.deepEqual(h.calls.linked, [{ id: 'd-1', acpSessionId: 'acp-1', jsonlPath: session.jsonlPath }]);
    assert.ok(h.calls.broadcasts >= 1);
  });

  S.test('history is NOT replayed — the restored transcript is the same file, appended to later', async () => {
    const h = restoreHarness();
    const { session } = h.placeholder();
    const existing = require('../../../lib/acp/dsh-transcript').createDshTranscriptWriter({
      dataDir: h.dataDir, acpSessionId: 'acp-1', cwd: '/tmp/ws',
    });
    existing.appendUserPrompt({ text: 'the original prompt', clientMessageId: 'sub-old' });
    await existing.whenIdle();
    const before = fs.readFileSync(session.jsonlPath, 'utf8');

    await S.dshSession.restoreDshSession(session, { source: 'attach' });
    assert.equal(fs.readFileSync(session.jsonlPath, 'utf8'), before, 'the restore writes nothing itself');
    session._dshTranscript.appendUserPrompt({ text: 'the next prompt', clientMessageId: 'sub-new' });
    await session._dshTranscript.whenIdle();
    const rows = fs.readFileSync(session.jsonlPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(rows.length, 2);
    assert.equal(rows[0].clientMessageId, 'sub-old');
    assert.equal(rows[1].clientMessageId, 'sub-new');
    // The reopened writer continued the chain instead of starting a second one.
    assert.equal(rows[1].parentUuid, rows[0].uuid);
  });

  S.test('a refused route becomes the session exit reason — never a silent own-key fallback', async () => {
    const h = restoreHarness({ routes: [] });
    const { session, client } = h.placeholder();
    assert.equal(await S.dshSession.restoreDshSession(session, { source: 'attach' }), false);
    assert.equal(h.calls.started.length, 0, 'nothing was spawned');
    assert.equal(session._dshExitReason.code, 'dsh_route_unavailable');
    assert.equal(session._exited, true);
    assert.equal(session._restoreDeferred, true, 'still restartable');
    assert.equal(session._lifecycleState, 'exited');
    assert.equal(session.env, undefined, 'no own-key env was invented');
    assert.equal(h.calls.frames.length, 1);
    assert.equal(h.calls.frames[0].ws, client);
    assert.equal(h.calls.frames[0].payload.type, 'exit');
    assert.equal(h.calls.frames[0].payload.reason, 'dsh_route_unavailable');
  });

  S.test('the own-key opt-out restores with no token at all', async () => {
    const h = restoreHarness();
    const { session } = h.placeholder({ routeAlias: 'dsh-own-key' });
    assert.equal(await S.dshSession.restoreDshSession(session, { source: 'attach' }), true);
    const started = h.calls.started[0];
    assert.equal(started.env.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(started.env.DSH_PERMISSION_MODE, 'workspace-write');
    assert.equal(started.patchPath, undefined);
    assert.equal(h.route.calls.registered.length, 0);
    assert.equal(session._dshRoute, undefined);
  });

  S.test('a start failure keeps the session in the map, reports the reason and releases the token', async () => {
    const h = restoreHarness({ startResult: { ok: false, code: 'dsh_not_found', message: 'no dsh on PATH' } });
    const { session, client } = h.placeholder();
    assert.equal(await S.dshSession.restoreDshSession(session, { source: 'attach' }), false);
    assert.equal(session._dshExitReason.code, 'dsh_not_found');
    assert.equal(session._restoreDeferred, true);
    assert.equal(h.calls.set.length, 0);
    assert.equal(h.calls.frames[0].ws, client);
    assert.equal(h.calls.frames[0].payload.message, 'no dsh on PATH');
    assert.equal(h.route.calls.revoked.length, 1, 'the minted token was released');
  });

  S.test('an already-live session is not started twice, and a concurrent wake is one start', async () => {
    const h = restoreHarness();
    const { session } = h.placeholder();
    h.runtime.setRunning(true);
    assert.equal(await S.dshSession.restoreDshSession(session, { source: 'attach' }), true);
    assert.equal(h.calls.started.length, 0, 'already running');

    const h2 = restoreHarness();
    const second = h2.placeholder().session;
    const both = await Promise.all([
      S.dshSession.restoreDshSession(second, { source: 'attach' }),
      S.dshSession.restoreDshSession(second, { source: 'queued-input' }),
    ]);
    assert.deepEqual(both, [true, true]);
    assert.equal(h2.calls.started.length, 1, 'one child, one start');
  });

  S.test('a non-dsh session is never touched', async () => {
    const h = restoreHarness();
    assert.equal(await S.dshSession.restoreDshSession({ id: 'w-1', type: 'memda' }, {}), false);
    assert.equal(await S.dshSession.restoreDshSession(null, {}), false);
    assert.equal(h.calls.started.length, 0);
  });

  S.test('an unexpected child exit marks the session restartable, and the NEXT Send resumes it', async () => {
    const h = restoreHarness();
    const session = {
      id: 'd-1', type: 'dsh', transport: 'acp', agentType: 'dsh', cwd: '/tmp/ws',
      title: 'DeepSeek Harness: /tmp/ws', label: 'DeepSeek Harness: /tmp/ws', clients: [],
      agentSessionId: 'acp-1', model_id: 'deepseek-v4p1-flash',
    };
    Object.defineProperty(session, '_dshRoute',
      { value: { token: S.ROUTE_TOKEN, alias: ROUTE_ALIAS, model: 'deepseek-v4p1-flash' }, enumerable: false, configurable: true });
    assert.equal(S.dshSession.markDshRestartable(session), true);
    assert.equal(session._restoreDeferred, true);
    assert.deepEqual(session._restoreTask.args, [ROUTE_ALIAS]);
    assert.equal(session._restoreTask.chat_session_id, 'acp-1');
    assert.equal(session._restoreTask.model_id, 'deepseek-v4p1-flash');
    assert.equal(JSON.stringify(session._restoreTask).includes(S.ROUTE_TOKEN), false, 'never the token');

    assert.equal(await S.dshSession.restoreDshSession(session, { source: 'queued-input' }), true);
    assert.equal(h.calls.started[0].resumeAcpSessionId, 'acp-1');
    assert.equal(session._restoreDeferred, false);
  });

  S.test('a session with an own-key route but no live alias still restarts on the own-key path', async () => {
    const h = restoreHarness();
    const session = { id: 'd-1', type: 'dsh', transport: 'acp', cwd: '/tmp/ws', clients: [], agentSessionId: 'acp-1' };
    assert.equal(S.dshSession.markDshRestartable(session), true);
    assert.deepEqual(session._restoreTask.args, ['dsh-own-key']);
    assert.equal(await S.dshSession.restoreDshSession(session, {}), true);
    assert.equal(h.calls.started[0].env.ANTHROPIC_AUTH_TOKEN, undefined);
  });

  S.test('the transcript path is derived from the ACP session id', () => {
    const h = restoreHarness();
    assert.equal(S.dshSession.dshTranscriptPathFor('acp-9'), path.join(h.dataDir, 'dsh-transcripts', 'acp-9.jsonl'));
  });
});

// --- suite 6: the dsh boot sweep -------------------------

S.describe('dsh boot sweep', () => {
  const { createDshTranscriptWriter } = require('../../../lib/acp/dsh-transcript');

  function dshSweepHarness(sessions, dataDir) {
    const reads = [];
    const instance = S.createStructuredSessionBootSweep({
      sessions,
      offthreadRead: async (opts) => {
        reads.push(opts.payload.path);
        try {
          const text = await fs.promises.readFile(opts.payload.path, 'utf8');
          return { entries: text.split('\n').filter(Boolean).map((line) => JSON.parse(line)) };
        } catch (error) {
          void error; // expected: no transcript yet is not an open turn
          return { entries: [] };
        }
      },
      restoreInterruptionBreaker: {},
      findLastMemdaTurnTerminal: () => null,
      detectOpenMemdaTurn: () => ({ open: false }),
      appendMemdaTurnTerminal: () => null,
      runtimeWorkRegistry: { retireTurnWithoutHydration: () => ({ persisted: null }) },
      statFilesOffThread: async (paths) => new Map(await Promise.all(paths.map(async (p) => {
        try {
          const st = await fs.promises.stat(p);
          return [p, { exists: true, mtimeMs: st.mtimeMs }];
        } catch (error) {
          void error; // expected: a missing transcript is simply not recent
          return [p, { exists: false, mtimeMs: 0 }];
        }
      }))),
      maxSessions: 200,
      maxAgeMs: 7 * 24 * 60 * 60 * 1000,
      getDataDir: () => dataDir,
      log: () => {},
      warn: () => {},
      error: () => {},
    });
    return { instance, reads };
  }

  function seed(dir, acpSessionId, { open }) {
    const writer = createDshTranscriptWriter({ dataDir: dir, acpSessionId, cwd: '/tmp/ws' });
    writer.appendUserPrompt({ text: 'do the thing', clientMessageId: 'sub-1' });
    if (!open) {
      writer.onUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'done' } });
      writer.flush();
    }
    return writer.whenIdle();
  }

  const rows = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));

  S.test('an open turn gets exactly ONE dsh_turn_interrupted row — and a second sweep adds nothing', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-sweep-'));
    S._harnessDirs.push(dataDir);
    await seed(dataDir, 'acp-sweep-1', { open: true });
    const jsonlPath = path.join(dataDir, 'dsh-transcripts', 'acp-sweep-1.jsonl');
    const sessions = new Map([['d1', {
      id: 'd1', type: 'dsh', transport: 'acp', cwd: '/tmp/ws', agentSessionId: 'acp-sweep-1', jsonlPath,
    }]]);
    const h = dshSweepHarness(sessions, dataDir);

    await h.instance.runDshBootTurnSweep();
    const after = rows(jsonlPath);
    assert.equal(after.length, 2);
    assert.equal(after[1].type, 'assistant');
    assert.equal(after[1].isApiErrorMessage, true);
    assert.equal(after[1].error, 'dsh_turn_interrupted');
    assert.equal(after[1].message.content[0].text, 'Turn interrupted by CTM restart');
    assert.equal(after[1].cwd, '/tmp/ws');

    // Idempotent: the row it wrote is terminal, so the next boot finds nothing open.
    await h.instance.runDshBootTurnSweep();
    const twice = rows(jsonlPath);
    assert.equal(twice.length, 2);
    assert.equal(twice.filter((r) => r.error === 'dsh_turn_interrupted').length, 1);
  });

  S.test('a transcript whose turn already ended is left byte-identical', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-sweep-'));
    S._harnessDirs.push(dataDir);
    await seed(dataDir, 'acp-sweep-2', { open: false });
    const jsonlPath = path.join(dataDir, 'dsh-transcripts', 'acp-sweep-2.jsonl');
    const before = fs.readFileSync(jsonlPath, 'utf8');
    const sessions = new Map([['d2', {
      id: 'd2', type: 'dsh', transport: 'acp', agentSessionId: 'acp-sweep-2', jsonlPath,
    }]]);
    const h = dshSweepHarness(sessions, dataDir);
    await h.instance.runDshBootTurnSweep();
    assert.equal(fs.readFileSync(jsonlPath, 'utf8'), before);
  });

  S.test('a session whose child is live right now is never swept', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-sweep-'));
    S._harnessDirs.push(dataDir);
    await seed(dataDir, 'acp-sweep-3', { open: true });
    const jsonlPath = path.join(dataDir, 'dsh-transcripts', 'acp-sweep-3.jsonl');
    const before = fs.readFileSync(jsonlPath, 'utf8');
    const sessions = new Map([['d3', {
      id: 'd3', type: 'dsh', transport: 'acp', agentSessionId: 'acp-sweep-3', jsonlPath,
      _dshTranscript: { appendUserPrompt() {} },
    }]]);
    const h = dshSweepHarness(sessions, dataDir);
    await h.instance.runDshBootTurnSweep();
    assert.equal(fs.readFileSync(jsonlPath, 'utf8'), before);
  });

  S.test('only dsh sessions are considered, and a dsh session with no derivable path is skipped', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-sweep-'));
    S._harnessDirs.push(dataDir);
    const sessions = new Map([
      ['w1', { id: 'w1', type: 'memda', jsonlPath: '/tmp/memda.jsonl' }],
      ['d4', { id: 'd4', type: 'dsh', transport: 'acp' }],
    ]);
    const h = dshSweepHarness(sessions, dataDir);
    await h.instance.runDshBootTurnSweep();
    assert.deepEqual(h.reads, []);
  });

  S.test('the one boot call runs both strategies', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-sweep-'));
    S._harnessDirs.push(dataDir);
    const sessions = new Map();
    const h = dshSweepHarness(sessions, dataDir);
    // Membership, not order: the export renames runMemda*→runMemda*, which moves the key in a sort.
    assert.deepEqual(new Set(Object.keys(h.instance)), new Set(['runDshBootTurnSweep', 'runStructuredBootTurnSweep', 'runMemdaBootTurnSweep', 'sweepDshSessionOpenTurn', 'sweepMemdaSessionOpenTurn']));
    await h.instance.runStructuredBootTurnSweep();
  });
});
// ── input ownership (split followup) ───────────────────────────────────────────────────────
// The mechanical split moved the golden ACP wire fixture's read out of the entry into
// parts/01-route-row.js behind `S.FIXTURE_PATH` (bound in init/01.js from `S.__dirname`), so
// tools/test-impact-graph.js resolves no read edge at all for the fixture: a wire change would neither
// select nor re-digest this test. This contract derives the reader, its target and its binding from the
// ACTUAL emitted AST (never a canned literal), proves the logical entry and its physical reader declare
// exactly that fixture, and proves the fixture's own sha moves the logical entry's input digest on a
// bounded in-memory world.
S.test('input ownership: the logical entry and its physical reader declare the golden ACP wire fixture', () => {
  const acorn = require('acorn');
  const crypto = require('node:crypto');
  const fsMod = require('node:fs');
  const pathMod = require('node:path');
  const graphLib = require('../../../../../tools/test-impact-graph.js');
  const digestLib = require('../../../../../tools/test-input-digest.js');

  const fragment = 'dsh-session.test';
  const testsDir = S.__dirname;                                        // the LOGICAL entry directory
  const repoRoot = require('@memda/shared/repo-root').resolveRepoRoot(testsDir);
  assert.equal(pathMod.resolve(testsDir), pathMod.resolve(__dirname, '..', '..'),
    'S.__dirname is the logical entry directory the declarations resolve against');
  const entryRel = `packages/ctm/tests/${fragment}.js`;
  const readerRels = [`${fragment}.js`, `${fragment}/parts/01-route-row.js`, `${fragment}/init/01.js`,
    `${fragment}/init/02.js`, `${fragment}/state.js`];
  const readerRepoRels = readerRels.map((rel) => `packages/ctm/tests/${rel}`);
  const sourceOf = new Map(readerRels.map((rel) => [rel, fsMod.readFileSync(pathMod.join(testsDir, rel), 'utf8')]));

  const walk = (node, ancestors, visit) => {
    if (!node || typeof node.type !== 'string') return;
    visit(node, ancestors);
    const next = ancestors.concat(node);
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
      const value = node[key];
      for (const child of Array.isArray(value) ? value : [value]) walk(child, next, visit);
    }
  };
  const moduleAlias = (node, spec) => (node.type === 'VariableDeclarator' && node.id.type === 'Identifier'
    && node.init && node.init.type === 'CallExpression' && node.init.callee.type === 'Identifier'
    && node.init.callee.name === 'require' && node.init.arguments[0] && node.init.arguments[0].value === spec
    ? node.id.name : null);
  const memberName = (node, object) => (node && node.type === 'MemberExpression' && !node.computed
    && node.object.type === 'Identifier' && node.object.name === object
    && node.property.type === 'Identifier' ? node.property.name : null);
  const literalString = (node) => (node && node.type === 'Literal' && typeof node.value === 'string' ? node.value : null);
  const calledProperty = (node, aliases, property) => Boolean(node) && node.type === 'CallExpression'
    && node.callee.type === 'MemberExpression' && !node.callee.computed
    && node.callee.object.type === 'Identifier' && aliases.has(node.callee.object.name)
    && node.callee.property.type === 'Identifier' && node.callee.property.name === property;

  // --- the fixture binding and the ONE read site, both derived from the emitted AST ------------------
  const bindings = new Map();
  const readSites = [];
  for (const [rel, source] of sourceOf) {
    const fsAliases = new Set();
    const pathAliases = new Set();
    walk(acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true }), [], (node) => {
      for (const spec of ['node:fs', 'fs']) { const alias = moduleAlias(node, spec); if (alias) fsAliases.add(alias); }
      for (const spec of ['node:path', 'path']) { const alias = moduleAlias(node, spec); if (alias) pathAliases.add(alias); }
      const name = node.type === 'AssignmentExpression' ? memberName(node.left, 'S') : null;
      if (name && (calledProperty(node.right, pathAliases, 'join') || calledProperty(node.right, pathAliases, 'resolve'))) {
        const [anchor, ...rest] = node.right.arguments;
        if (memberName(anchor, 'S') === '__dirname' && rest.length > 0
          && rest.every((argument) => literalString(argument) !== null)) {
          bindings.set(name, rest.map((argument) => literalString(argument)));
        }
      }
      if (!calledProperty(node, fsAliases, 'readFileSync')) return;
      const target = memberName(node.arguments[0], 'S');
      if (target && literalString(node.arguments[1]) === 'utf8') readSites.push({ rel, target });
    });
  }
  assert.equal(bindings.size, 1,
    `exactly one S.<name> = path.<join|resolve>(S.__dirname, …) binding must exist (found: ${[...bindings.keys()].join(', ')})`);
  assert.equal(readSites.length, 1,
    `exactly one fs.readFileSync(S.<name>, 'utf8') site must exist (found ${readSites.length}: ${JSON.stringify(readSites)})`);
  const [fixtureName, segments] = [...bindings][0];
  assert.equal(readSites[0].target, fixtureName, 'the read site must read the bound path');
  assert.equal(readSites[0].rel, `${fragment}/parts/01-route-row.js`,
    'the physical reader is the split part that kept the read, not the binding-only init file');

  const fixtureAbs = pathMod.resolve(testsDir, ...segments);
  const fixtureRel = pathMod.posix.normalize(pathMod.relative(repoRoot, fixtureAbs));
  assert.equal(pathMod.isAbsolute(fixtureRel), false, 'the reader must not address a path outside the repo');
  assert.equal(fixtureRel.startsWith('..'), false, `${fixtureAbs} must resolve inside the repo`);
  assert.ok(fixtureRel.startsWith('packages/ctm/tests/fixtures/'),
    `${fixtureRel} must live under the tests fixtures root`);
  assert.equal(S[fixtureName], fixtureAbs, 'the live state must hold the derived fixture path');

  // --- declarations: the logical entry and the physical reader, and nothing else --------------------
  const declaredPerReader = new Map(readerRels.map((rel) => [rel,
    digestLib.parseDeclaredInputsFromText(pathMod.join(testsDir, rel), sourceOf.get(rel))
      .map((abs) => pathMod.posix.normalize(pathMod.relative(repoRoot, abs)))]));
  const declaredFlat = [...declaredPerReader].flatMap(([, globs]) => globs);
  assert.equal(declaredFlat.some((glob) => /[*?[\]]/.test(glob)), false,
    'this fixture is an exact read, never a wildcard');
  assert.deepEqual(declaredPerReader.get(`${fragment}.js`), [fixtureRel],
    'the logical entry must declare the golden wire fixture its part reads');
  assert.deepEqual(declaredPerReader.get(`${fragment}/parts/01-route-row.js`), [fixtureRel],
    'the physical reader must declare the fixture it actually reads');
  assert.deepEqual(declaredPerReader.get(`${fragment}/init/01.js`), [],
    'the binding-only init file declares no physical read');
  assert.deepEqual([...new Set(declaredFlat)].sort(), [fixtureRel],
    'the declarations must be exactly the fixture the readers read — nothing more, nothing less');

  // --- result-cache + selection probe on a bounded in-memory world -----------------------------------
  const controlRel = 'packages/ctm/package.json';
  const world = new Map([...sourceOf].map(([rel, text]) => [`packages/ctm/tests/${rel}`, text]));
  world.set(fixtureRel, 'synthetic-fixture:golden-acp-wire\n');
  world.set(controlRel, 'synthetic-control:unrelated-to-this-test\n');
  const blobShaOf = (map) => new Map([...map].map(([rel, text]) => [rel, crypto.createHash('sha1').update(text).digest('hex')]));
  const readText = (map) => (rel) => {
    const text = map.get(rel);
    if (text === undefined) throw new Error(`unexpected digest read: ${rel}`);
    return text;
  };
  const digestOf = (map) => digestLib.digestForTest(entryRel, {
    graph: { edges: new Map([[entryRel, new Set(readerRepoRels)]]), readEdges: new Map() },
    rootDir: repoRoot,
    tier: 'unit',
    resourceClass: ['pure'],
    blobShaOf: blobShaOf(map),
    readText: readText(map),
    assetDigestFor: () => '83e4e7169a48cce7fa0311c1426ad4a989d9e2ab88284b111362fbb17be517cd', // held fixed: only declared input shas may move the digest
  }).digest;
  const base = digestOf(world);
  assert.match(base, /^[0-9a-f]{64}$/, 'the bounded probe must produce a valid digest');
  const mutated = new Map(world);
  mutated.set(fixtureRel, `${world.get(fixtureRel)}\n fixture mutation\n`);
  assert.notEqual(digestOf(mutated), base, 'the golden wire fixture must move the logical entry input digest');
  const controlMutated = new Map(world);
  controlMutated.set(controlRel, `${world.get(controlRel)}\n control mutation\n`);
  assert.equal(digestOf(controlMutated), base, 'an unrelated tracked file must not move the digest');
  const deleted = new Map(world);
  deleted.delete(fixtureRel);
  assert.throws(() => digestOf(deleted),
    (error) => error.code === 'DECLARED_INPUT_NOT_FOUND',
    'a deleted fixture must fail closed as a declared input, never silently digest the same');

  const declaredTargets = new Set(digestLib.declaredTestInputShas(repoRoot, new Set(readerRepoRels), {
    blobShaOf: blobShaOf(world), readText: readText(world),
  }).map(([rel]) => rel));
  assert.deepEqual([...declaredTargets].sort(), [fixtureRel],
    'the canonical declaration expansion must produce exactly the fixture read edge');
  const execGraph = {
    edges: new Map([[entryRel, new Set(readerRepoRels)]]),
    reverse: new Map(readerRepoRels.map((rel) => [rel, new Set([entryRel])])),
    readEdges: new Map([[entryRel, new Set(declaredTargets)]]),
    readReverse: new Map([...declaredTargets].map((rel) => [rel, new Set([entryRel])])),
    execEdges: new Map(),
    execReverse: new Map(),
    dynamicCounts: new Map(),
  };
  const hit = graphLib.selectTests(execGraph, [fixtureRel], { tests: [entryRel] });
  assert.ok(hit.selected.has(entryRel), 'the fixture must select the logical entry');
  assert.deepEqual(hit.unmapped, [], 'the fixture must be a known graph input');
  assert.equal(graphLib.selectTests(execGraph, [controlRel], { tests: [entryRel] }).selected.has(entryRel), false,
    'an unrelated tracked file must not select the logical entry');
});
