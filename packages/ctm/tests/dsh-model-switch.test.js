'use strict';

/*
 * The DeepSeek Harness (`dsh`) live model/effort switch, server side. A dsh tab is an ACP child, so
 * the switch is the ACP primitive `session/set_config_option` on the SAME child (one route) or one
 * INTENTIONAL stop plus the existing restore path (another route) — never a hand-built option value,
 * never a queued write behind an open turn, and never a token in a log, frame or row.
 *
 * Covered here:
 * (a) a same-route pick sends exactly ONE `session/set_config_option { configId:'model' }` with the
 * OPAQUE value from the bridge's own `configOptions`, the request settles `applied`, and the
 * owner seam is re-bound to the new model;
 * (b) an effort pick sends exactly one `set_config_option` for the bridge-declared effort option;
 * (c) a pick made while a turn is open returns `dsh_turn_in_flight` and sends nothing;
 * (d) a model the bridge does not offer returns `dsh_option_unavailable` and sends nothing;
 * (e) a CROSS-route pick stops the child, mints the new route (`prepareDshRoute` with the NEW
 * alias), resumes the SAME ACP session id on the next child, releases the old route token
 * exactly once, and rewrites the durable route record;
 * (f) `lead-model-switch-runtime` routes a dsh tab to this controller and leaves a claude tab on
 * the journaled machine.
 *
 * The ACP child is a fake throughout — the golden `session/new` result plus a fake
 * `set_config_option` that applies the write to its own `configOptions` and answers with the new list,
 * which is exactly what the bridge does. No real dsh process, no proxy, no network.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Writable } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createDshSessionRuntime } = require('../lib/acp/dsh-session-runtime');
const { createDshLaunchModel } = require('../lib/acp/dsh-launch-model');
const { createDshPromptLane } = require('../lib/acp/dsh-prompt-lane');
const dshSession = require('../lib/session-create/dsh-session');
const { normalizeAgentType, detectAgentType } = require('../lib/agent-capabilities');

const FIXTURE_PATH = path.join(__dirname, 'fixtures/acp/dsh-0.2.1-rc.2-turn.jsonl');
const PINNED_NODE = '/pinned/node/v25.2.1/bin/node';

const ROUTE_ALIAS = 'portkey-int-example-modal';
const OTHER_ALIAS = 'portkey-int-other';
const ROUTE_FACTS = 'a'.repeat(64);
const ROUTE_PORT = 4599;
const MODEL_A = 'deepseek-v4p1-flash';
const MODEL_B = 'deepseek-v4p1-pro';
const MODEL_C = 'deepseek-v4p1-mini';
// The ACP session id the golden `session/new` returns: the SAME id must come back from
// `session/resume` after a cross-route relaunch.
const GOLDEN_ACP_ID = '5e556ee9-5e55-445a-8574-6e5dcc4c688d';

// --- the golden wire fixture -------------------------------------------------

function goldenResults() {
  const records = fs.readFileSync(FIXTURE_PATH, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const resultFor = (id) => records
    .find((record) => record.dir === 'agent->client' && record.msg && record.msg.id === id && !record.msg.method)
    .msg.result;
  return { initialize: resultFor(1), newSession: resultFor(2) };
}

const GOLDEN = goldenResults();
assert.equal(GOLDEN.newSession.sessionId, GOLDEN_ACP_ID, 'the fixture moved: this file hard-codes its ACP id');

// The bridge's own `configOptions`: the model option's `currentValue`/`value` are the JSON PAIRS the
// picker round-trips, the effort option is a flat select. `configOptionEntries` (lib/session-create/
// dsh-session.js) is the ONE flattening the controller reads.
function pairFor(model) { return JSON.stringify(['anthropic', model]); }
function optionsFor(currentModel, currentEffort = 'off') {
  return [
    {
      id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: pairFor(currentModel),
      options: [{
        group: 'anthropic', name: 'anthropic',
        options: [
          { value: pairFor(MODEL_A), name: MODEL_A },
          { value: pairFor(MODEL_B), name: MODEL_B },
          { value: pairFor(MODEL_C), name: MODEL_C },
        ],
      }],
    },
    {
      id: 'reasoning_effort', name: 'Reasoning effort', category: 'reasoning_effort', type: 'select',
      currentValue: currentEffort,
      options: [{ value: 'off', name: 'off' }, { value: 'low', name: 'low' }, { value: 'high', name: 'high' }],
    },
  ];
}

// --- fakes -------------------------------------------------------------------

// Applies a `session/set_config_option` the way the bridge does: the option's own entry list decides
// whether the value exists, and the WHOLE new list comes back as the reply's `configOptions`.
function applyConfigOption(options, configId, value) {
  if (!Array.isArray(options)) return null;
  if (!options.some((entry) => entry && entry.id === configId)) return null;
  return options.map((option) => (option && option.id === configId
    ? { ...option, currentValue: value }
    : option));
}

// One ACP child stand-in per spawn: EventEmitters, a Writable stdin that records every frame, and a
// `kill`/stdin-end path that really ends the process (so the runtime's stop ladder completes without
// real timers). `session/prompt` is deliberately NOT answered — that is what a turn in flight is.
function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.written = [];
  child.kills = [];
  child.pid = 4242;
  child.options = optionsFor(MODEL_A);
  child.reply = (id, payload) => child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id, ...payload })}\n`);
  let buffer = '';
  child.stdin = new Writable({
    write(chunk, encoding, cb) {
      buffer += chunk.toString();
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        child.written.push(msg);
        if (msg.method === 'session/prompt') continue; // an open turn: no reply, ever
        setImmediate(() => {
          if (msg.method === 'initialize') child.reply(msg.id, { result: GOLDEN.initialize });
          else if (msg.method === 'session/new') child.reply(msg.id, { result: { ...GOLDEN.newSession, configOptions: child.options } });
          else if (msg.method === 'session/resume') child.reply(msg.id, { result: { ...GOLDEN.newSession, sessionId: msg.params.sessionId, configOptions: child.options } });
          else if (msg.method === 'session/close') child.reply(msg.id, { result: {} });
          else if (msg.method === 'session/set_config_option') {
            const next = applyConfigOption(child.options, msg.params.configId, msg.params.value);
            if (!next) child.reply(msg.id, { error: { code: -32602, message: 'unknown option' } });
            else { child.options = next; child.reply(msg.id, { result: { configOptions: next } }); }
          } else child.reply(msg.id, { error: { code: -32601, message: 'Method not found' } });
        });
      }
      cb();
    },
  });
  // The transport's stdin end is a real EOF for the child; a killed child closes asynchronously.
  const realEnd = child.stdin.end.bind(child.stdin);
  child.stdin.end = (...args) => { setImmediate(() => child.emit('close', 0, null)); return realEnd(...args); };
  child.kill = (signal) => { child.kills.push(signal); setImmediate(() => child.emit('close', null, signal)); return true; };
  return child;
}

function routeRow(id) {
  return {
    id,
    base_url: 'https://portkey.example/v1',
    upstream_apis: ['anthropic-messages'],
    enabled: true,
    model_deployments: [MODEL_A, MODEL_B, MODEL_C].map((wireModelId) => ({
      protocol: 'anthropic-messages',
      wireModelId,
      factsRevision: ROUTE_FACTS,
      contextTokens: 131072,
      inputModalities: ['text', 'image'],
      reasoningLevels: ['low', 'high'],
    })),
  };
}

// A routed fake route feed: no proxy, no port, no Memda. Each registration mints the NEXT token, so
// "the OLD token was released exactly once" is a precise claim rather than a `deepEqual(undefined)`.
function fakeRouteDeps({ getDataDir } = {}) {
  const calls = { revoked: [], registered: [], health: 0, pushed: [], probed: [] };
  const routes = [routeRow(ROUTE_ALIAS), routeRow(OTHER_ALIAS)];
  const deps = {
    listRoutes: async () => routes,
    proxyPort: () => ROUTE_PORT,
    supervisor: {
      isRunning: () => true,
      async registerLeadToken(registration) { calls.registered.push(registration); return { ok: true, token: `ctml_token_${calls.registered.length}` }; },
      async revokeLeadToken(value) { calls.revoked.push(value); return { ok: true }; },
    },
    readiness: () => ({
      async waitForProxyHealth() { calls.health += 1; },
      async pushRoutesIfNeeded(alias) { calls.pushed.push(alias); },
      async probeUpstream(input) { calls.probed.push(input); },
    }),
    getDataDir: () => getDataDir(),
  };
  return { deps, calls };
}

const _harnessDirs = [];
test.after(() => {
  for (const dir of _harnessDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function tick() { return new Promise((resolve) => setImmediate(resolve)); }
async function settle(times = 8) { for (let i = 0; i < times; i += 1) await tick(); }

// The model-state runtime seam, hand-rolled so this file stays a unit test: it records every owner
// write (the DURABLE row is asserted in tests-integration/dsh-model-owner.test.js) and exposes the
// tuple `bindDshModelOwner` asks for.
function fakeModelState() {
  const applied = [];
  return {
    applied,
    snapshot: (session, agentType) => (session && session.agentSessionId && Number.isSafeInteger(session._modelProcessGeneration)
      ? { ctmSessionId: session.id, agentType, providerSessionId: session.agentSessionId, processGeneration: session._modelProcessGeneration }
      : null),
    async applyResult(session, result) {
      applied.push(result);
      session.model_state = { resolved: { value: (result.observations[0] || {}).value || null } };
      return { deferred: false };
    },
    async hydrate() {},
  };
}

/**
 * The whole server-side rig: the REAL runtime over fake ACP children, the REAL dsh create/restore
 * path, the REAL lead-model controller, and the REAL prompt lane (so `isTurnInFlight` is the
 * production predicate, not a stub).
 */
function harness() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-switch-'));
  _harnessDirs.push(dataDir);
  const children = [];
  const logs = [];
  const exits = [];
  const calls = { upserts: [], frames: [], created: [], broadcasts: 0, startupTasks: [], generations: [], diagnostics: [], leadRoutes: [] };
  const modelState = fakeModelState();
  const route = fakeRouteDeps({ getDataDir: () => dataDir });
  const sessions = new Map();

  const runtime = createDshSessionRuntime({
    resolveCliCommand: () => '/usr/local/bin/dsh',
    realpath: (p) => p,
    execPath: PINNED_NODE,
    spawnFn: () => { const child = fakeChild(); children.push(child); return child; },
    log: (entry) => logs.push(entry),
    onExit: (id, info) => exits.push({ id, info }),
    isTurnInFlight: (id) => lane.isTurnInFlight(id),
  });

  const deps = {
    dshRuntime: runtime,
    dshRouteDeps: route.deps,
    modelStateRuntime: modelState,
    codingSessionGenerationRuntime: {
      async allocateGeneration() { calls.generations.push(1); return { generation: calls.generations.length }; },
    },
    getDataDir: () => dataDir,
    linkSession: () => {},
    // Everything a user's shell might still export: the routed child must see NONE of it.
    buildLaunchEnv: () => ({
      DSH_PERMISSION_MODE: 'workspace-write',
      DEEPSEEK_API_KEY: 'sk-' + 'deepseek-must-not-reach-the-child',
      ANTHROPIC_API_KEY: 'sk-' + 'anthropic-must-not-reach-the-child',
      ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
    }),
    normalizeAgentType,
    detectAgentType,
    now: () => 1700000000000,
    setSessionAttentionFields: () => {},
    setSession: (id, session) => sessions.set(id, session),
    setupQueueForSession: () => {},
    telemetry: { track: () => {} },
    detachOwnerMutation: (_label, fn) => fn(),
    dbModule: { upsertSession: (id, row) => calls.upserts.push({ id, row }) },
    hostname: 'test-host',
    sendCreated: (ws, session, opts) => calls.created.push({ ws, session, opts }),
    broadcastSessionList: () => { calls.broadcasts += 1; },
    logError: () => {},
    wsSend: (ws, payload) => calls.frames.push(JSON.parse(payload)),
    addStartupTaskWithRetry: (label, args) => { calls.startupTasks.push({ label, args }); },
  };
  dshSession.configure(() => deps);

  // The REAL lane, wired exactly as server.js wires it: its own predicate is what the runtime asks.
  const lane = createDshPromptLane({
    getSession: (id) => sessions.get(id),
    getRuntime: (id) => runtime.get(id),
    storeStatus: () => null,
  });

  const ctl = createDshLaunchModel({
    getSessionInfo: (id) => {
      const session = sessions.get(id);
      if (!session) return null;
      return {
        type: session.type,
        agent: detectAgentType(session.cmd || ''),
        live: runtime.isRunning(id),
        processGeneration: session._modelProcessGeneration || 0,
      };
    },
    getSession: (id) => sessions.get(id) || null,
    dshRuntime: runtime,
    dshSession,
    broadcast: (frame) => calls.frames.push(frame),
    diagnostic: (id, kind, detail) => calls.diagnostics.push({ id, kind, detail }),
    persistLeadRoute: async (id, agent, leadRoute) => { calls.leadRoutes.push({ id, agent, route: leadRoute }); },
    now: () => 1700000000000,
    newId: () => 'req-id-1',
  });

  const create = (id, routeAlias = ROUTE_ALIAS) => dshSession.createDshSession({
    agentType: 'dsh', cwd: '/tmp/dsh-switch', id,
    launchParams: { cmd: 'dsh', title: 'DeepSeek Harness: /tmp/dsh-switch' },
    msg: { cmd: 'dsh', ...(routeAlias ? { routeAlias } : {}) },
    ws: { readyState: 1 },
  });

  return { runtime, lane, ctl, deps, sessions, children, calls, logs, exits, modelState, route, dataDir, create };
}

const switchBody = (over = {}) => ({
  scope: 'session', request_kind: 'launch_model', client_request_id: 'req-1', ...over,
});

const configOptionWrites = (child) => child.written.filter((msg) => msg.method === 'session/set_config_option');

// ============================================================================================
// (a) — the same-route model pick
// ============================================================================================

describe('(a) a same-route model pick writes the model option in place', () => {
  test('(a) exactly ONE set_config_option with configId model and the OPAQUE pair value', async () => {
    const h = harness();
    assert.equal(await h.create('dsh-a'), true);
    const session = h.sessions.get('dsh-a');
    const live = h.runtime.get('dsh-a');
    assert.equal(live.configOptions[0].currentValue, pairFor(MODEL_A), 'the bridge reports model A at create');

    const res = await h.ctl.request('dsh-a', switchBody({ model_id: MODEL_B }));
    assert.equal(res.ok, true);
    assert.equal(res.request.state, 'applied', 'the switch is confirmed by the bridge reply');
    assert.equal(res.request.phase, 'applied');
    assert.equal(res.request.model_id, MODEL_B);
    assert.equal(res.request.agent, 'dsh');
    assert.equal(res.request.settled_at, 1700000000000);

    const writes = configOptionWrites(h.children[0]);
    assert.equal(writes.length, 1, 'exactly ONE config-option write');
    assert.equal(writes[0].params.configId, 'model');
    assert.equal(writes[0].params.value, pairFor(MODEL_B), 'the OPAQUE value, never the plain id');
    assert.equal(writes[0].params.sessionId, GOLDEN_ACP_ID);
    // No second child was spawned: a same-route pick never restarts the process.
    assert.equal(h.children.length, 1);
    assert.equal(h.route.calls.registered.length, 1, 'the route was minted once, at create');
    assert.deepEqual(h.route.calls.revoked, []);

    // The owner seam re-bound from the runtime's own observer path (`acceptConfigOptions`' route).
    await settle();
    assert.equal(h.modelState.applied.length, 2, 'the create bind plus ONE switch rebind');
    const last = h.modelState.applied[h.modelState.applied.length - 1];
    assert.equal(last.owner.ctmSessionId, 'dsh-a');
    assert.equal(last.observations[0].value, MODEL_B, 'the owner row moves to the picked model');
    assert.equal(last.observations[0].source, 'dsh:config-option');
    assert.equal(last.observations[0].providerId, 'dsh');
    assert.equal(h.sessions.get('dsh-a').model_state.resolved.value, MODEL_B);
    assert.equal(session.agentSessionId, GOLDEN_ACP_ID);
  });

  test('(a) a pick naming the SAME route id is still an in-place write (no restart)', async () => {
    const h = harness();
    await h.create('dsh-a2');
    const res = await h.ctl.request('dsh-a2', switchBody({ model_id: MODEL_C, route_id: ROUTE_ALIAS }));
    assert.equal(res.ok, true);
    assert.equal(res.request.state, 'applied');
    assert.equal(configOptionWrites(h.children[0]).length, 1);
    assert.equal(h.children.length, 1, 'the same route never relaunches the child');
    assert.equal(h.route.calls.registered.length, 1);
  });

  test('(a) the request is readable back and a SAME client_request_id is an idempotent replay', async () => {
    const h = harness();
    await h.create('dsh-a3');
    const first = await h.ctl.request('dsh-a3', switchBody({ model_id: MODEL_B }));
    const replay = await h.ctl.request('dsh-a3', switchBody({ model_id: MODEL_B }));
    assert.deepEqual(replay.request, first.request);
    assert.equal(configOptionWrites(h.children[0]).length, 1, 'a replay writes nothing');
    assert.deepEqual(h.ctl.get('dsh-a3'), first.request);
    assert.equal(h.ctl.get('nope'), null);
  });
});

// ============================================================================================
// (b) — the effort pick
// ============================================================================================

describe('(b) an effort pick writes the bridge-declared effort option', () => {
  test('(b) one set_config_option for configId reasoning_effort, and the pick settles applied', async () => {
    const h = harness();
    await h.create('dsh-b');
    const res = await h.ctl.request('dsh-b', switchBody({ effort: 'high', effort_only: true }));
    assert.equal(res.ok, true);
    assert.equal(res.request.state, 'applied');
    assert.equal(res.request.effort, 'high');
    assert.equal(res.request.effort_only, true);

    const writes = configOptionWrites(h.children[0]);
    assert.equal(writes.length, 1, 'exactly ONE config-option write');
    assert.equal(writes[0].params.configId, 'reasoning_effort');
    assert.equal(writes[0].params.value, 'high');
    // The effort write alone never restarts the child.
    assert.equal(h.children.length, 1);
  });

  test('(b) a model AND an effort in one pick write the model first, then the effort', async () => {
    const h = harness();
    await h.create('dsh-b2');
    const res = await h.ctl.request('dsh-b2', switchBody({ model_id: MODEL_B, effort: 'low' }));
    assert.equal(res.ok, true);
    const writes = configOptionWrites(h.children[0]);
    assert.deepEqual(writes.map((w) => w.params.configId), ['model', 'reasoning_effort']);
    assert.deepEqual(writes.map((w) => w.params.value), [pairFor(MODEL_B), 'low']);
  });

  test('(b) an effort level the bridge does not offer is refused, and nothing is sent', async () => {
    const h = harness();
    await h.create('dsh-b3');
    const res = await h.ctl.request('dsh-b3', switchBody({ effort: 'ludicrous', effort_only: true }));
    assert.equal(res.ok, false);
    assert.equal(res.code, 'dsh_option_unavailable');
    assert.equal(configOptionWrites(h.children[0]).length, 0);
  });
});

// ============================================================================================
// (c)/(d) — refusals that send nothing
// ============================================================================================

describe('(c) a pick while a turn is open is refused, never queued', () => {
  test('(c) dsh_turn_in_flight with the sentence, and NOTHING reaches the child', async () => {
    const h = harness();
    await h.create('dsh-c');
    // The REAL lane owns the turn registry: a delivered prompt whose `session/prompt` never settles
    // is exactly "the harness is answering right now".
    await h.lane.wrapDeliver(() => { throw new Error('the fallback deliverer must not be reached'); })(
      { sessionId: 'dsh-c', text: 'hello', submissionId: 'sub-1', source: 'web' },
    );
    await settle();
    assert.equal(h.lane.turnState('dsh-c').inFlight, true, 'the lane reports the open turn');
    assert.equal(h.lane.isTurnInFlight('dsh-c'), true);
    assert.equal(h.runtime.isTurnInFlight('dsh-c'), true, 'the runtime asks the lane');
    const before = h.children[0].written.length;

    const res = await h.ctl.request('dsh-c', switchBody({ model_id: MODEL_B }));
    assert.equal(res.ok, false);
    assert.equal(res.code, 'dsh_turn_in_flight');
    assert.equal(res.status, 409);
    assert.equal(res.message, 'DeepSeek Harness is answering right now. Pick again when the turn ends.');
    assert.equal(h.children[0].written.length, before, 'NOTHING was sent — the pick is not queued');
    assert.equal(configOptionWrites(h.children[0]).length, 0);
    assert.equal(h.children.length, 1);
    assert.equal(h.ctl.get('dsh-c'), null, 'a refused pick leaves no request behind');

    // The turn ends (its child died mid-turn — the lane's own clearing path); the SAME pick now goes
    // through, so the refusal was a refusal and not a wedge.
    h.lane.onChildExit('dsh-c');
    assert.equal(h.lane.isTurnInFlight('dsh-c'), false);
    const after = await h.ctl.request('dsh-c', switchBody({ model_id: MODEL_B, client_request_id: 'req-2' }));
    assert.equal(after.ok, true);
    assert.equal(configOptionWrites(h.children[0]).length, 1);
  });
});

describe('(d) an option the bridge does not offer is refused, never invented', () => {
  test('(d) an unknown model id is dsh_option_unavailable and NOTHING is sent', async () => {
    const h = harness();
    await h.create('dsh-d');
    const before = h.children[0].written.length;
    const res = await h.ctl.request('dsh-d', switchBody({ model_id: 'deepseek-v9-imaginary' }));
    assert.equal(res.ok, false);
    assert.equal(res.code, 'dsh_option_unavailable');
    assert.equal(res.status, 409);
    assert.equal(res.message, 'This DeepSeek Harness session does not offer that option.');
    assert.equal(h.children[0].written.length, before);
    assert.equal(h.children.length, 1, 'a refused pick never restarts the child');
    assert.equal(h.route.calls.registered.length, 1);
    assert.equal(h.ctl.get('dsh-d').state, 'failed', 'the failed pick is readable back');
  });

  test('(d) a missing session is 404 session_not_found, and a foreign agent never reaches this controller', async () => {
    const h = harness();
    await h.create('dsh-d2');
    const missing = await h.ctl.request('nope', switchBody({ model_id: MODEL_B }));
    assert.equal(missing.status, 404);
    assert.equal(missing.code, 'session_not_found');

    // A claude row in the same map must NOT be answered here (the runtime routes by getSessionInfo).
    h.sessions.set('c-1', { id: 'c-1', type: 'pty', cmd: 'claude', agentSessionId: 'x' });
    const foreign = await h.ctl.request('c-1', switchBody({ model_id: MODEL_B }));
    assert.equal(foreign.status, 404);
    assert.equal(foreign.code, 'session_not_found');
    assert.equal(configOptionWrites(h.children[0]).length, 0);
  });

  test('a parked/childless tab is refused not_live rather than written to', async () => {
    const h = harness();
    await h.create('dsh-d3');
    h.sessions.get('dsh-d3')._restoreDeferred = true;
    const res = await h.ctl.request('dsh-d3', switchBody({ model_id: MODEL_B }));
    assert.equal(res.ok, false);
    assert.equal(res.code, 'not_live');
    assert.equal(configOptionWrites(h.children[0]).length, 0);
  });

  test('a stale expected_process_generation is refused model_owner_changed, and nothing is sent', async () => {
    const h = harness();
    await h.create('dsh-d4');
    const res = await h.ctl.request('dsh-d4', switchBody({ model_id: MODEL_B, expected_process_generation: 99 }));
    assert.equal(res.ok, false);
    assert.equal(res.code, 'model_owner_changed');
    assert.equal(configOptionWrites(h.children[0]).length, 0);
    // The generation the create actually allocated is accepted.
    const ok = await h.ctl.request('dsh-d4', switchBody({ model_id: MODEL_B, expected_process_generation: 1 }));
    assert.equal(ok.ok, true);
  });

  test('a malformed body is refused (400) before anything is installed', async () => {
    const h = harness();
    await h.create('dsh-d5');
    const cases = [
      [{ scope: 'session+default', request_kind: 'launch_model', client_request_id: 'r', model_id: MODEL_B }, 'invalid_scope'],
      [{ scope: 'session', request_kind: 'not_a_kind', client_request_id: 'r', model_id: MODEL_B }, 'invalid_request_kind'],
      [{ scope: 'session', request_kind: 'launch_model', model_id: MODEL_B }, 'invalid_request'],
      [{ scope: 'session', request_kind: 'launch_model', client_request_id: 'r' }, 'invalid_model_id'],
      [{ scope: 'session', request_kind: 'launch_model', client_request_id: 'r', model_id: 'x'.repeat(300) }, 'invalid_model_id'],
      [{ scope: 'session', request_kind: 'launch_model', client_request_id: 'r', model_id: MODEL_B, route_id: 'y'.repeat(300) }, 'invalid_route_id'],
      [{ scope: 'session', request_kind: 'launch_model', client_request_id: 'r', model_id: MODEL_B, effort: 'z'.repeat(64) }, 'invalid_effort'],
    ];
    for (const [body, code] of cases) {
      const res = await h.ctl.request('dsh-d5', body);
      assert.equal(res.ok, false, JSON.stringify(body));
      assert.equal(res.code, code, JSON.stringify(body));
      assert.equal(res.status, 400, JSON.stringify(body));
    }
    assert.equal(configOptionWrites(h.children[0]).length, 0);
    assert.equal(h.ctl.get('dsh-d5'), null);
  });
});

// ============================================================================================
// (e) — the cross-route relaunch
// ============================================================================================

describe('(e) a cross-route pick stops the child and resumes the SAME ACP session', () => {
  test('(e) old token released once, new alias minted, session/resume on the same ACP id', async () => {
    const h = harness();
    assert.equal(await h.create('dsh-e'), true);
    const session = h.sessions.get('dsh-e');
    assert.equal(session._dshRoute.alias, ROUTE_ALIAS);
    assert.equal(session._dshRoute.token, 'ctml_token_1');
    assert.equal(h.route.calls.registered.length, 1);
    assert.equal(h.route.calls.registered[0].ctmSessionId, 'dsh-e');
    assert.equal(h.children.length, 1);

    // The pick is on ANOTHER route: the child cannot be patched in place, so it must be stopped.
    const res = await h.ctl.request('dsh-e', switchBody({ model_id: MODEL_B, route_id: OTHER_ALIAS }));

    assert.equal(res.ok, true, `the relaunch must succeed (${res.code || ''} ${res.message || ''})`);
    assert.equal(res.request.state, 'applied');
    assert.equal(res.request.route_id, OTHER_ALIAS);
    assert.equal(res.request.relaunched_at, 1700000000000);

    // 1. The old child was stopped WITHOUT `session/close`: the next child resumes this ACP
    // session, so it must stay open); its exit was reported after the stdin EOF the ladder sends.
    assert.equal(h.children[0].written.some((msg) => msg.method === 'session/close'), false);
    // 2. A SECOND child, started on the NEW alias, resuming the SAME ACP session id.
    assert.equal(h.children.length, 2);
    const resumed = h.children[1].written.filter((msg) => msg.method === 'session/resume');
    assert.equal(resumed.length, 1, 'the new child resumes, never starts a new session');
    assert.equal(resumed[0].params.sessionId, GOLDEN_ACP_ID, 'the SAME ACP session id');
    assert.equal(h.children[1].written.filter((msg) => msg.method === 'session/new').length, 0);
    // 3. prepareDshRoute ran with the NEW alias, and minted a second token.
    assert.equal(h.route.calls.registered.length, 2, 'a fresh token per child');
    assert.equal(h.route.calls.registered[1].ctmSessionId, 'dsh-e');
    assert.deepEqual(h.route.calls.registered[1].aliases, [OTHER_ALIAS], 'the NEW alias is what was minted');
    // 4. The OLD route token was released exactly once (the runtime's one-shot onStopped hook).
    assert.deepEqual(h.route.calls.revoked, ['ctml_token_1']);
    assert.equal(session._dshRoute.token, 'ctml_token_2');
    assert.equal(session._dshRoute.alias, OTHER_ALIAS);
    // 5. The stop was INTENTIONAL: server.js must not treat a route switch as a crash.
    assert.equal(h.exits.length, 1);
    assert.equal(h.exits[0].info.intentional, true);
    // 6. The durable route record is the NEW alias (what a later CTM restart resumes on).
    const last = h.calls.startupTasks[h.calls.startupTasks.length - 1];
    assert.equal(last.label, 'dsh');
    assert.deepEqual(last.args[3], [OTHER_ALIAS]);
    assert.equal(last.args[0], 'dsh-e');
    assert.equal(last.args[7], GOLDEN_ACP_ID, 'the ACP id to resume is unchanged');
    // 7. No config-option write happened on either child: the relaunch IS the switch.
    assert.equal(configOptionWrites(h.children[0]).length, 0);
    assert.equal(configOptionWrites(h.children[1]).length, 0);
    // 8. The session came back LIVE — a route switch never leaves it looking asleep.
    assert.equal(session._restoreDeferred, false);
    assert.equal(session._lifecycleState, 'live');
    assert.equal(h.runtime.isRunning('dsh-e'), true);
    // 9. The startup task is the ONE durable route record: the claude/codex lead-route store is not used.
    assert.deepEqual(h.calls.leadRoutes, []);
    // 10. No key or token ever leaves the child env: nothing in a frame, row or diagnostic.
    const everything = JSON.stringify({ frames: h.calls.frames, startupTasks: h.calls.startupTasks, upserts: h.calls.upserts, diagnostics: h.calls.diagnostics });
    assert.equal(everything.includes('ctml_token'), false, 'no token in any frame, row or diagnostic');
    assert.equal(everything.includes('sk-' + 'deepseek-must-not-reach-the-child'), false);
    assert.equal(everything.includes('sk-' + 'anthropic-must-not-reach-the-child'), false);
  });

  test('(e) a cross-route pick while a turn is open is refused and the child is left running', async () => {
    const h = harness();
    await h.create('dsh-e2');
    await h.lane.wrapDeliver(() => { throw new Error('unreachable'); })(
      { sessionId: 'dsh-e2', text: 'hi', submissionId: 'sub-2', source: 'web' },
    );
    await settle();
    const res = await h.ctl.request('dsh-e2', switchBody({ model_id: MODEL_B, route_id: OTHER_ALIAS }));
    assert.equal(res.ok, false);
    assert.equal(res.code, 'dsh_turn_in_flight');
    assert.equal(h.children.length, 1, 'the child is NOT stopped while it is answering');
    assert.deepEqual(h.route.calls.revoked, []);
  });

  test('(e) a relaunch onto an unusable route settles failed and surfaces the reason', async () => {
    const h = harness();
    await h.create('dsh-e3');
    const res = await h.ctl.request('dsh-e3', switchBody({ model_id: MODEL_B, route_id: 'no-such-route' }));
    assert.equal(res.ok, false);
    assert.equal(res.code, 'dsh_route_unavailable');
    assert.equal(res.status, 409);
    assert.ok(res.request, 'the failed request is readable back');
    assert.equal(res.request.state, 'failed');
    assert.equal(res.request.reason, 'dsh_route_unavailable');
    // The old token was still released once (the child really did stop), and no new one minted.
    assert.deepEqual(h.route.calls.revoked, ['ctml_token_1']);
    assert.equal(h.route.calls.registered.length, 1);
    assert.equal(h.sessions.get('dsh-e3')._restoreDeferred, true, 'a failed relaunch stays restartable');
    assert.equal(h.ctl.get('dsh-e3').state, 'failed');
  });
});

// ============================================================================================
// the controller surface
// ============================================================================================

describe('the controller surface', () => {
  test('cancel refuses when there is nothing in flight, and notifyObservation is a no-op', async () => {
    const h = harness();
    await h.create('dsh-f');
    const none = h.ctl.cancel('dsh-f');
    assert.equal(none.ok, false);
    assert.equal(none.status, 409);
    assert.equal(none.code, 'lead_switch_not_cancellable');
    assert.equal(none.message, 'There is no pending model switch to cancel.');
    assert.equal(h.ctl.notifyObservation('dsh-f'), undefined);
    assert.equal(h.ctl.cancel('nope').code, 'lead_switch_not_cancellable');
  });
});

// ============================================================================================
// (f) — routing in lead-model-switch-runtime
// ============================================================================================

describe('(f) lead-model-switch-runtime routes a dsh tab to this controller', () => {
  function runtimeHarness() {
    const { EventEmitter } = require('node:events');
    const { createLeadModelSwitchRuntime } = require('../lib/lead-model-switch-runtime');
    const bus = new EventEmitter();
    const sessions = new Map();
    const dshCalls = { setModel: [], setEffort: [], relaunch: [], isTurn: [] };
    const leadRoutes = [];
    const chain = optionsFor(MODEL_A);
    sessions.set('d1', {
      id: 'd1', type: 'dsh', transport: 'acp', agentType: 'dsh', cmd: 'dsh',
      agentSessionId: GOLDEN_ACP_ID, model_id: MODEL_A, clients: [],
      _dshRoute: { token: 'ctml_mem_only', alias: ROUTE_ALIAS, model: MODEL_A },
    });
    sessions.set('c1', {
      id: 'c1', type: 'pty', cmd: 'claude', ptyProcess: { pid: 1 },
      _launchEnvOverrides: {}, model_id: 'sonnet',
    });
    const dshRuntime = {
      isRunning: (id) => id === 'd1',
      get: (id) => (id === 'd1' ? { acpSessionId: GOLDEN_ACP_ID, configOptions: chain } : null),
      isTurnInFlight: (id) => { dshCalls.isTurn.push(id); return false; },
      async setModel(id, args) {
        dshCalls.setModel.push({ id, args });
        const next = applyConfigOption(chain, 'model', args.value);
        if (next) { chain.length = 0; chain.push(...next); }
        return { ok: true, configOptions: chain };
      },
      async setEffort(id, level, args) { dshCalls.setEffort.push({ id, level, args }); return { ok: true, configOptions: chain }; },
      async stop() { return { ok: true }; },
    };
    const rt = createLeadModelSwitchRuntime({
      getSession: (id) => sessions.get(id),
      detectAgentType,
      lifecycleResumeTarget: () => 'ses-1',
      extractResumeTarget: () => null,
      parkSession: async () => ({ ok: true }),
      startDeferredRestoreSession: async () => true,
      liveStatusForSession: (s) => s.status,
      isWaitingForInput: () => false,
      isBlockingWaitingForInput: () => false,
      waitingReasonForSession: () => '',
      providerActivelyGenerating: () => false,
      getHeadlessViewportRead: async () => ({ ok: true, text: 'screen' }),
      stripAnsi: (t) => t,
      broadcast: () => {},
      statusBus: bus,
      recordSessionDiagnostic: () => {},
      dbModule: {
        getSessionLeadEffort: () => null, deleteSessionLeadEffort: () => 0,
        getSessionLeadRoute: () => null, deleteSessionLeadRoute: () => 0,
        setSessionLeadRoute: (row) => { leadRoutes.push(row); },
      },
      requestOwner: async () => ({ revision: 0, intent: null }),
      requestMemdaData: async () => { throw new Error('a dsh pick must not read the Memda catalog'); },
      opencodeVersion: async () => null,
      listOpencodeModels: async () => [],
      dshRuntime,
      dshSession: { ...dshSession, relaunchDshSession: async (...args) => { dshCalls.relaunch.push(args); return { ok: true }; } },
    });
    return { rt, dshCalls, sessions, leadRoutes };
  }

  test('1(f) a dsh tab is answered by the dsh controller; a claude tab still reaches the journaled machine', async () => {
    const h = runtimeHarness();
    const dshRes = await h.rt.request('d1', switchBody({ model_id: MODEL_B }));
    assert.equal(dshRes.ok, true, JSON.stringify(dshRes));
    assert.equal(dshRes.request.agent, 'dsh', 'the dsh controller answered');
    assert.equal(dshRes.request.state, 'applied');
    assert.equal(h.dshCalls.setModel.length, 1);
    assert.equal(h.dshCalls.setModel[0].id, 'd1');
    assert.equal(h.dshCalls.setModel[0].args.value, pairFor(MODEL_B));
    assert.deepEqual(h.dshCalls.relaunch, [], 'a same-route pick does not relaunch');
    // service.get reads the same controller entry back.
    assert.equal(h.rt.get('d1').state, 'applied');

    // A claude tab is NOT answered by the dsh controller: that controller's ONLY 404 is
    // `session_not_found`, and a claude row is present, so the journaled machine (which has its own
    // owner/route preconditions) is what answered instead.
    const claudeRes = await h.rt.request('c1', { scope: 'session', model_id: 'sonnet', client_request_id: 'c-req' });
    assert.equal(claudeRes.ok, false, JSON.stringify(claudeRes));
    assert.notEqual(claudeRes.code, 'session_not_found');
    assert.equal(h.dshCalls.setModel.length, 1, 'the claude tab never reached the dsh controller');
    assert.deepEqual(h.dshCalls.relaunch, []);
    assert.equal(h.rt.get('c1'), null, 'the dsh controller holds no entry for the claude tab');
  });

  test('1(f) a dsh cross-route pick reaches the dsh controller’s relaunch, not the park/argv path', async () => {
    const h = runtimeHarness();
    const res = await h.rt.request('d1', switchBody({ model_id: MODEL_B, route_id: OTHER_ALIAS }));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.request.state, 'applied');
    assert.equal(h.dshCalls.relaunch.length, 1);
    assert.equal(h.dshCalls.relaunch[0][0].id, 'd1');
    assert.deepEqual(h.dshCalls.relaunch[0][1], { routeAlias: OTHER_ALIAS, model: MODEL_B });
    assert.equal(h.dshCalls.setModel.length, 0, 'a cross-route pick never writes config options');
    // No session_lead_route row: the dsh startup task (persistDshRouteAlias) is the durable record.
    assert.equal(h.leadRoutes.length, 0);
  });
});

// ============================================================================================
// Nothing secret is ever written out
// ============================================================================================

describe('5 the routed token stays in memory', () => {
  test('the live route (token included) is non-enumerable and never serialized', async () => {
    const h = harness();
    await h.create('dsh-g');
    const session = h.sessions.get('dsh-g');
    assert.equal(session._dshRoute.token, 'ctml_token_1');
    assert.equal(Object.keys(session).includes('_dshRoute'), false);
    assert.equal(JSON.stringify(session).includes('ctml_token'), false);
    assert.equal(JSON.stringify(h.calls.upserts).includes('ctml_token'), false);
    assert.equal(h.logs.some((entry) => String(entry.msg || '').includes('ctml_token')), false);
    const patch = fs.readFileSync(path.join(h.dataDir, 'dsh', 'patches', 'dsh-g.yml'), 'utf8');
    assert.equal(patch.includes('ctml_token'), false);
  });
});
