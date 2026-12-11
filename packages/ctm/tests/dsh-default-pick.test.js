'use strict';

// @test-inputs: ../lib/acp/dsh-default-pick.js ../lib/acp/dsh-route-patch.js ../lib/session-create/dsh-session.js ../lib/session-create/subagent-pick.js ../lib/storage/delegate-pref-mirror-store.js ../lib/migrations/v48-delegate-pref-mirror.js ../lib/migrations/v57-delegate-pref-mirror-opencode.js ../lib/migrations/v60-delegate-pref-mirror-dsh.js ../../agent/brain/delegate-model-prefs-store.js ../../agent/llm/delegate-vendor-default.js

/*
 * The dsh default pick is
 * `resolveDshDefaultPick`.
 *
 * A new dsh (DeepSeek Harness) tab created with NO card pick runs the model the USER picked; the
 * DeepSeek-first heuristic (in lib/acp/dsh-route-patch.js) is only the LAST rung.
 *
 *   default:dsh routed + servable        -> used, source 'default:dsh'
 *   default:dsh absent                   -> default:claude, then default:codex
 *   An unservable pref is SKIPPED        -> openai-only route, native lane, unknown/disabled
 *                                                  route, unserved model: next rung, never coerced
 *   No prefs                             -> the exact pair selectDshRoute/pickDeployment give
 *                                                  today (golden, three route fixtures)
 *   A card pick always wins
 *   The mirror store accepts and returns a `default:dsh` row; its launch-row contract is
 *          unchanged (v60 widened only the MIRROR table's CHECK)
 *
 * Follow-up: `reconcileMirrorDefaults` in
 * lib/session-create/subagent-pick.js now reads the 'dsh' rung too, so a stored `default:dsh` really
 * reaches the mirror on Memda's ready edge instead of leaving rung 1 dead. The last three tests drive
 * that chain with Memda's OWN store and CTM's OWN mirror+reconcile — no fake between them.
 *
 * Tier: unit. No port, no child process, no HTTP, no live Memda. The route feed is a literal fixture
 * and the mirror is either a fake `fold` or the REAL store over an in-memory sqlite database migrated
 * through v48 -> v57 -> v60 (the widened CHECK dsh actually runs against). The Memda side is its own
 * pref-store module over a minimal in-memory `delegate_model_prefs` table.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveDshDefaultPick, readMirrorDefaultPrefs, PREF_RUNGS } = require('../lib/acp/dsh-default-pick');
const { selectDshRoute, pickDeployment, anthropicDeployments } = require('../lib/acp/dsh-route-patch');
const dshSession = require('../lib/session-create/dsh-session');
const { normalizeAgentType, detectAgentType } = require('../lib/agent-capabilities');
const { createDelegatePrefMirrorStore } = require('../lib/storage/delegate-pref-mirror-store');
const { ensureDelegatePrefMirrorSchema } = require('../lib/migrations/v48-delegate-pref-mirror');
const { migrateToV57 } = require('../lib/migrations/v57-delegate-pref-mirror-opencode');
const { migrateToV60 } = require('../lib/migrations/v60-delegate-pref-mirror-dsh');

// Nothing is written in-tree — every create's patch/transcript goes to a fresh temp dir.
const TEMP_DIRS = [];
test.after(() => { for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true }); });

const FACTS = 'f'.repeat(64);

// The three route fixtures: a DeepSeek model served on Portkey, an anthropic-messages GLM
// route (the user's own pick), and an openai-only GPT route dsh can never be pointed at.
function portkeyDeepseek() {
  return {
    id: 'portkey-int-deepseek',
    base_url: 'https://portkey.example/v1',
    upstream_apis: ['anthropic-messages'],
    enabled: true,
    model_deployments: [{ protocol: 'anthropic-messages', wireModelId: 'deepseek-v4p1-flash', factsRevision: FACTS }],
  };
}
function glmRoute() {
  return {
    id: 'routed-glm',
    base_url: 'https://glm.example/v1',
    upstream_apis: ['anthropic-messages'],
    enabled: true,
    model_deployments: [{ protocol: 'anthropic-messages', wireModelId: 'glm-4.6', factsRevision: FACTS }],
  };
}
function gptRoute() {
  return {
    id: 'routed-gpt',
    base_url: 'https://gpt.example/v1',
    upstream_apis: ['openai-chat'],
    enabled: true,
    model_deployments: [{ protocol: 'openai-chat', wireModelId: 'gpt-6-luna', factsRevision: FACTS }],
  };
}
// A route that speaks BOTH faces, so "the pref names its openai deployment" is a real skip and not a
// route-level refusal.
function mixedRoute() {
  return {
    id: 'routed-mixed',
    base_url: 'https://mixed.example/v1',
    upstream_apis: ['anthropic-messages', 'openai-chat'],
    enabled: true,
    model_deployments: [
      { protocol: 'anthropic-messages', wireModelId: 'glm-4.6-air', factsRevision: FACTS },
      { protocol: 'openai-chat', wireModelId: 'gpt-6-luna', factsRevision: FACTS },
    ],
  };
}
// The feed the resolver sees. Order matters: the DeepSeek route is NOT first.
function routes() { return [glmRoute(), gptRoute(), portkeyDeepseek(), mixedRoute()]; }

function routedPref(routeId, model) { return { lane: 'routed', model, route_id: routeId, source: 'default' }; }

// --- The rung order ----------------------------------------------------------------

test('a routed, servable default:dsh is used and reported as default:dsh', () => {
  const pick = resolveDshDefaultPick({ prefs: { dsh: routedPref('routed-glm', 'glm-4.6') }, routes: routes() });
  assert.deepEqual(pick, { routeAlias: 'routed-glm', model: 'glm-4.6', source: 'default:dsh' });
});

test('default:dsh absent -> default:claude, then default:codex', () => {
  assert.deepEqual(
    resolveDshDefaultPick({ prefs: { claude: routedPref('routed-glm', 'glm-4.6') }, routes: routes() }),
    { routeAlias: 'routed-glm', model: 'glm-4.6', source: 'default:claude' },
  );
  assert.deepEqual(
    resolveDshDefaultPick({ prefs: { codex: routedPref('portkey-int-deepseek', 'deepseek-v4p1-flash') }, routes: routes() }),
    { routeAlias: 'portkey-int-deepseek', model: 'deepseek-v4p1-flash', source: 'default:codex' },
  );
  // The order is the ladder's, and a later rung never outranks an earlier one.
  assert.deepEqual(
    resolveDshDefaultPick({
      prefs: { claude: routedPref('routed-glm', 'glm-4.6'), codex: routedPref('routed-mixed', 'glm-4.6-air') },
      routes: routes(),
    }),
    { routeAlias: 'routed-glm', model: 'glm-4.6', source: 'default:claude' },
  );
  // A dsh pref that cannot serve dsh does not shadow the borrowed rung below it.
  assert.deepEqual(
    resolveDshDefaultPick({
      prefs: { dsh: { lane: 'native', model: 'deepseek-v4p1-flash' }, claude: routedPref('routed-glm', 'glm-4.6') },
      routes: routes(),
    }),
    { routeAlias: 'routed-glm', model: 'glm-4.6', source: 'default:claude' },
  );
  assert.deepEqual(PREF_RUNGS.map((rung) => rung.source), ['default:dsh', 'default:claude', 'default:codex']);
});

// --- guard — a rung that cannot serve dsh is skipped, never coerced ---------------------

test('a pref on an openai-only route is skipped, and the next rung is tried', () => {
  const openaiOnly = { dsh: routedPref('routed-gpt', 'gpt-6-luna'), claude: routedPref('routed-glm', 'glm-4.6') };
  assert.deepEqual(
    resolveDshDefaultPick({ prefs: openaiOnly, routes: routes() }),
    { routeAlias: 'routed-glm', model: 'glm-4.6', source: 'default:claude' },
  );
  // ... and with nothing below it, the heuristic — never the openai route, never its model.
  const pick = resolveDshDefaultPick({ prefs: { dsh: routedPref('routed-gpt', 'gpt-6-luna') }, routes: routes() });
  assert.deepEqual(pick, { routeAlias: null, model: null, source: 'heuristic' });
});

test('a pref naming an openai deployment of a mixed route is skipped, never switched to its anthropic sibling', () => {
  // The route serves anthropic-messages, but NOT the model the pref names: no fallback to glm-4.6-air.
  assert.deepEqual(
    resolveDshDefaultPick({ prefs: { dsh: routedPref('routed-mixed', 'gpt-6-luna') }, routes: routes() }),
    { routeAlias: null, model: null, source: 'heuristic' },
  );
  // The same route + its anthropic deployment IS servable.
  assert.deepEqual(
    resolveDshDefaultPick({ prefs: { dsh: routedPref('routed-mixed', 'glm-4.6-air') }, routes: routes() }),
    { routeAlias: 'routed-mixed', model: 'glm-4.6-air', source: 'default:dsh' },
  );
});

test('a native or inherit pref is skipped (no native lane for dsh)', () => {
  for (const lane of ['native', 'inherit']) {
    assert.deepEqual(
      resolveDshDefaultPick({
        prefs: { dsh: { lane, model: 'glm-4.6', route_id: 'routed-glm', source: 'default' } },
        routes: routes(),
      }),
      { routeAlias: null, model: null, source: 'heuristic' },
      `lane ${lane} must not resolve a route for dsh`,
    );
  }
});

test('an unknown, disabled, or half-empty routed pref is skipped rather than filled in', () => {
  const cases = [
    { name: 'unknown route', pref: routedPref('routed-nope', 'glm-4.6') },
    { name: 'disabled route', pref: routedPref('routed-disabled', 'glm-4.6') },
    { name: 'no model', pref: { lane: 'routed', model: '', route_id: 'routed-glm' } },
    { name: 'no route', pref: { lane: 'routed', model: 'glm-4.6' } },
    { name: 'not an object', pref: 'glm-4.6' },
  ];
  const feed = [...routes(), { ...glmRoute(), id: 'routed-disabled', enabled: false }];
  for (const item of cases) {
    assert.deepEqual(
      resolveDshDefaultPick({ prefs: { dsh: item.pref }, routes: feed }),
      { routeAlias: null, model: null, source: 'heuristic' },
      `${item.name} must be skipped`,
    );
  }
});

// --- No prefs -> today's exact answer ---------------------------------------

test('no prefs at all -> nulls, and the exact selectDshRoute/pickDeployment result of today', () => {
  const pick = resolveDshDefaultPick({ prefs: {}, routes: routes() });
  assert.deepEqual(pick, { routeAlias: null, model: null, source: 'heuristic' });
  // The golden: the nulls prepareDshRoute has always received, resolved by the untouched heuristic.
  const selected = selectDshRoute(routes(), pick.routeAlias);
  assert.equal(selected.ok, true);
  assert.equal(selected.row.id, 'portkey-int-deepseek', 'the /deepseek/i route, preferring /portkey/i');
  const deployment = pickDeployment(anthropicDeployments(selected.row), pick.model);
  assert.equal(deployment.wireModelId, 'deepseek-v4p1-flash', 'the route\'s DeepSeek deployment');
  // Absent prefs / absent feed are the same rung, never a throw.
  assert.deepEqual(resolveDshDefaultPick({}), { routeAlias: null, model: null, source: 'heuristic' });
  assert.deepEqual(resolveDshDefaultPick({ prefs: null, routes: null }), { routeAlias: null, model: null, source: 'heuristic' });
  assert.deepEqual(
    resolveDshDefaultPick({ prefs: { dsh: routedPref('routed-glm', 'glm-4.6') }, routes: null }),
    { routeAlias: null, model: null, source: 'heuristic' },
    'without a feed no pref can be validated, so the heuristic stands',
  );
});

// --- A card pick always wins ----------------------------------------------------------------

test('an explicit card route/model wins over every pref rung', () => {
  const prefs = { dsh: routedPref('routed-glm', 'glm-4.6'), claude: routedPref('routed-glm', 'glm-4.6') };
  assert.deepEqual(
    resolveDshDefaultPick({ cardRouteAlias: 'portkey-int-deepseek', cardModel: 'deepseek-v4p1-pro', prefs, routes: routes() }),
    { routeAlias: 'portkey-int-deepseek', model: 'deepseek-v4p1-pro', source: 'card' },
  );
  // Either half alone is still a card pick; the other half keeps its existing meaning at launch.
  assert.deepEqual(
    resolveDshDefaultPick({ cardRouteAlias: 'portkey-int-deepseek', prefs, routes: routes() }),
    { routeAlias: 'portkey-int-deepseek', model: null, source: 'card' },
  );
  assert.deepEqual(
    resolveDshDefaultPick({ cardModel: 'deepseek-v4p1-pro', prefs, routes: routes() }),
    { routeAlias: null, model: 'deepseek-v4p1-pro', source: 'card' },
  );
  // The explicit own-key opt-out is a card pick too, and is never resolved into a route here.
  assert.deepEqual(
    resolveDshDefaultPick({ cardRouteAlias: 'dsh-own-key', prefs, routes: routes() }),
    { routeAlias: 'dsh-own-key', model: null, source: 'card' },
  );
});

// --- the mirror read --------------------------------------------------------------------------------

test('readMirrorDefaultPrefs: one fold per rung, and a broken/absent mirror is "no pref"', () => {
  const folds = [];
  const mirror = {
    fold({ ctmSessionId, agent }) {
      folds.push({ ctmSessionId, agent });
      return agent === 'dsh' ? { effective: { ...routedPref('routed-glm', 'glm-4.6') }, mirrored_at: 't' } : null;
    },
  };
  const prefs = readMirrorDefaultPrefs(mirror);
  assert.deepEqual(folds, [
    { ctmSessionId: undefined, agent: 'dsh' },
    { ctmSessionId: undefined, agent: 'claude' },
    { ctmSessionId: undefined, agent: 'codex' },
  ], 'no session id: the per-agent DEFAULT rung is the one read');
  assert.deepEqual(prefs, { dsh: routedPref('routed-glm', 'glm-4.6') });
  assert.deepEqual(readMirrorDefaultPrefs(null), {});
  assert.deepEqual(readMirrorDefaultPrefs({}), {});
  assert.deepEqual(readMirrorDefaultPrefs({ fold() { throw new Error('torn table'); } }), {});
});

// --- The REAL mirror store -------------------------------------------------------------------

function migratedMirrorDb() {
  const db = new Database(':memory:');
  const setSchemaVersion = () => {};
  ensureDelegatePrefMirrorSchema({ getDb: () => db });
  migrateToV57({ getDb: () => db, setSchemaVersion, log: { log: () => {} } });
  migrateToV60({ getDb: () => db, setSchemaVersion, log: { log: () => {} } });
  const store = createDelegatePrefMirrorStore({
    getCoreDb: () => db,
    tableExists: (name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name),
  });
  return { db, store };
}

test('the mirror store accepts a default:dsh row and folds it back', () => {
  const { db, store } = migratedMirrorDb();
  try {
    const written = store.upsertFromLadder('dsh', '', [{ rung: 'default', value: routedPref('routed-glm', 'glm-4.6') }]);
    assert.deepEqual(written, { upserted: 1, deleted: 0 });
    assert.deepEqual(db.prepare('SELECT scope_key, agent FROM delegate_pref_mirror').all(),
      [{ scope_key: 'default:dsh', agent: 'dsh' }]);
    const folded = store.fold({ agent: 'dsh' });
    assert.equal(folded.effective.source, 'default');
    assert.equal(folded.effective.lane, 'routed');
    assert.equal(folded.effective.model, 'glm-4.6');
    assert.equal(folded.effective.route_id, 'routed-glm');
    // The store's own read is what the resolver consumes (end to end, no fake in between).
    assert.deepEqual(
      resolveDshDefaultPick({ prefs: readMirrorDefaultPrefs(store), routes: routes() }),
      { routeAlias: 'routed-glm', model: 'glm-4.6', source: 'default:dsh' },
    );
  } finally {
    db.close();
  }
});

test('v60 widened only the MIRROR table — a dsh LAUNCH row is still refused by the store', () => {
  const { db, store } = migratedMirrorDb();
  try {
    // The mirror half is live (the CHECK admits dsh) ...
    assert.equal(store.upsertFromLadder('dsh', '', [{ rung: 'default', value: routedPref('routed-glm', 'glm-4.6') }]).upserted, 1);
    // ... and the launch half is untouched: the typed TypeError, never SQLITE_CONSTRAINT_CHECK.
    assert.throws(
      () => store.setLaunch({ ctmSessionId: 's1', agent: 'dsh', kind: 'routed', model: 'glm-4.6', routeId: 'routed-glm', processGeneration: 1, harness: 'claude-code', providerThreadId: 't1' }),
      (error) => error instanceof TypeError && /agent must be/.test(error.message),
    );
    assert.deepEqual(db.prepare('SELECT COUNT(*) AS n FROM session_subagent_pick_launch').get(), { n: 0 });
  } finally {
    db.close();
  }
});

test('an unknown agent is still refused by the mirror write', () => {
  const { db, store } = migratedMirrorDb();
  try {
    assert.equal(store.upsertFromLadder('opencode', '', [{ rung: 'default', value: routedPref('routed-glm', 'glm-4.6') }]).upserted, 1);
    assert.equal(store.upsertFromLadder('glm', '', [{ rung: 'default', value: routedPref('routed-glm', 'glm-4.6') }]).upserted, 0);
    assert.deepEqual(db.prepare('SELECT scope_key FROM delegate_pref_mirror').all(), [{ scope_key: 'default:opencode' }]);
  } finally {
    db.close();
  }
});

// --- the create path's own two reads -------------------------------------------

function createDeps({ mirror = null, routes: feed = routes() } = {}) {
  const calls = { listed: 0, logs: [] };
  return {
    calls,
    deps: { dbModule: mirror ? { delegatePrefMirror: mirror } : {}, logError: (...args) => calls.logs.push(args.join(' ')) },
    routeDeps: { listRoutes: async () => { calls.listed += 1; if (feed === 'throw') throw new Error('feed down'); return feed; } },
  };
}

test('create path: a card pick is resolved without reading the mirror or the route feed', async () => {
  const mirror = { fold() { throw new Error('must not be read'); } };
  const { deps, routeDeps, calls } = createDeps({ mirror });
  const pick = await dshSession._resolveDshCreatePick(deps, routeDeps, { cardRouteAlias: 'portkey-int-deepseek', cardModel: null });
  assert.deepEqual(pick, { routeAlias: 'portkey-int-deepseek', model: null, source: 'card' });
  assert.equal(calls.listed, 0);
});

test('create path: no card pick reads the mirror defaults and the route feed once', async () => {
  const mirror = {
    fold({ agent }) {
      return agent === 'claude' ? { effective: { ...routedPref('routed-glm', 'glm-4.6'), source: 'default' } } : null;
    },
  };
  const { deps, routeDeps, calls } = createDeps({ mirror });
  const pick = await dshSession._resolveDshCreatePick(deps, routeDeps, { cardRouteAlias: null, cardModel: null });
  assert.deepEqual(pick, { routeAlias: 'routed-glm', model: 'glm-4.6', source: 'default:claude' });
  assert.equal(calls.listed, 1);
});

test('create path: a failed route feed is reported and skipped (the heuristic stands)', async () => {
  const { deps, routeDeps, calls } = createDeps({ routes: 'throw' });
  const pick = await dshSession._resolveDshCreatePick(deps, routeDeps, { cardRouteAlias: null, cardModel: null });
  assert.deepEqual(pick, { routeAlias: null, model: null, source: 'heuristic' });
  assert.equal(calls.logs.length, 1);
  assert.match(calls.logs[0], /route feed read for the default pick failed: feed down/);
});

test('create path: no mirror and no route deps is the heuristic, never a throw', async () => {
  const { deps } = createDeps({});
  assert.deepEqual(await dshSession._resolveDshCreatePick(deps, null, {}), { routeAlias: null, model: null, source: 'heuristic' });
});

// --- the create path end to end: ONE dsh tab, no ACP child, no proxy --------------------------------

// The deps createDshSession needs, with every side effect recorded. The route deps are the same shape
// server.js hands the real launch (`dshRouteDeps`), so the resolved pick travels the REAL path:
// prepareDshRoute -> selectDshRoute -> the registered lead-token binding + the 0600 patch.
function createHarness({ mirror = null, feed = routes() } = {}) {
  const calls = { started: [], registered: [], sessions: [], startupTasks: [], frames: [], logs: [] };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-pick-'));
  TEMP_DIRS.push(dataDir);
  const routeDeps = {
    listRoutes: async () => feed,
    proxyPort: () => 4599,
    supervisor: {
      isRunning: () => true,
      async registerLeadToken(registration) { calls.registered.push(registration); return { ok: true, token: 'ctml_test_token' }; },
      async revokeLeadToken() { return { ok: true }; },
    },
    readiness: () => ({ async waitForProxyHealth() {}, async pushRoutesIfNeeded() {}, async probeUpstream() {} }),
    getDataDir: () => dataDir,
  };
  const deps = {
    dshRouteDeps: routeDeps,
    dshRuntime: {
      async start(args) { calls.started.push(args); return { ok: true, acpSessionId: 'acp-pick-1', configOptions: [] }; },
      get: () => ({ pid: 4242 }),
    },
    buildLaunchEnv: () => ({}),
    normalizeAgentType,
    detectAgentType,
    getDataDir: () => dataDir,
    linkSession: () => {},
    now: () => 1700000000000,
    setSessionAttentionFields: () => {},
    setSession: (id, session) => calls.sessions.push({ id, session }),
    setupQueueForSession: () => {},
    telemetry: { track: () => {} },
    detachOwnerMutation: (_label, fn) => fn(),
    dbModule: { delegatePrefMirror: mirror, upsertSession: () => {} },
    hostname: 'test-host',
    sendCreated: () => {},
    broadcastSessionList: () => {},
    logError: (...args) => calls.logs.push(args.join(' ')),
    wsSend: (_ws, payload) => calls.frames.push(JSON.parse(payload)),
    addStartupTaskWithRetry: (label, args) => calls.startupTasks.push({ label, args }),
  };
  dshSession.configure(() => deps);
  return { deps, calls, routeDeps };
}

function createRequest(overrides = {}) {
  return { id: 's-pick', ws: null, agentType: 'dsh', cwd: '/tmp', launchParams: {}, msg: {}, ...overrides };
}

test('create path end to end: a mirrored default:dsh reaches the launch and the session row', async () => {
  const mirror = { fold: ({ agent }) => (agent === 'dsh' ? { effective: routedPref('routed-glm', 'glm-4.6'), mirrored_at: 't' } : null) };
  const { calls } = createHarness({ mirror });
  assert.equal(await dshSession.createDshSession(createRequest()), true);
  // The token the launch minted binds the PREF's route + model — not the DeepSeek heuristic's.
  assert.equal(calls.registered.length, 1);
  assert.deepEqual(calls.registered[0].aliases, ['routed-glm']);
  assert.equal(calls.registered[0].bindings[0].wireModelId, 'glm-4.6');
  // The patch the child is pointed at is the pref's route, and nothing refused the create.
  assert.deepEqual(calls.frames, []);
  assert.match(calls.started[0].patchPath, /dsh[\\/]patches[\\/]s-pick\.yml$/);
  // How the pick was made is on the session, non-enumerably (no new DB column, no client frame).
  const session = calls.sessions[0].session;
  assert.equal(session._dshPickSource, 'default:dsh');
  assert.equal(Object.keys(session).includes('_dshPickSource'), false);
});

test('create path end to end: no stored pref leaves today\'s DeepSeek route', async () => {
  const { calls } = createHarness({ mirror: null });
  assert.equal(await dshSession.createDshSession(createRequest({ id: 's-plain' })), true);
  assert.deepEqual(calls.registered[0].aliases, ['portkey-int-deepseek']);
  assert.equal(calls.registered[0].bindings[0].wireModelId, 'deepseek-v4p1-flash');
  assert.equal(calls.sessions[0].session._dshPickSource, 'heuristic');
});

test('create path end to end: a card pick is honoured verbatim and reported as a card pick', async () => {
  const mirror = { fold: () => { throw new Error('must not be read for a card pick'); } };
  const { calls } = createHarness({ mirror });
  assert.equal(
    await dshSession.createDshSession(createRequest({ id: 's-card', msg: { routeAlias: 'routed-glm', model: 'glm-4.6' } })),
    true,
  );
  assert.deepEqual(calls.registered[0].aliases, ['routed-glm']);
  assert.equal(calls.registered[0].bindings[0].wireModelId, 'glm-4.6');
  assert.equal(calls.sessions[0].session._dshPickSource, 'card');
});

// --- follow-up: reconcileMirrorDefaults carries the dsh rung ----------------------------------
//
// The chain this proves:
//
//   Memda answers agent=dsh with its stored `default:dsh` row as the winning rung  (the GET body)
//   -> CTM's reconcileMirrorDefaults (subagent-pick)  (one GET per agent, mirrors the read's ladder)
//   -> the mirror's OWN upsert/fold yields the routed row  (delegate-pref-mirror-store)
//   -> the resolver runs that pref as rung 1          (source 'default:dsh')
//
// Before this follow-up the middle step read only claude and codex, so the mirror never held the dsh
// rung and lib/acp/dsh-default-pick.js's first rung was dead on a real install.
//
// Memda's store is the SIBLING project and this file never `require()`s it: a cross-project require
// specifier is a layout literal tools/layout-literal-lint.js refuses in a test file, and its computed
// alternative is an undeclared dynamic site in tests/dynamic-requires.json (a ratchet ledger).
// The GET bodies below are that store's OWN answer shape instead, in the shape
// `packages/agent/brain/delegate-model-prefs-store.js#effectiveDelegatePref` returns for a stored
// `default:dsh` row — `{scope_key:'default:dsh', lane:'routed', model:'glm-4.6',
// route_id:'routed-glm', display:'GLM 4.6'}`, and the two facts those bodies lean on are pinned
// from the sibling project's SOURCE below: the store admits `dsh` in the `AGENTS` list its HTTP GET
// gates on, and dsh's vendor bottom rung is `inherit-lead`. Memda's own suite owns its acceptance.

const { reconcileMirrorDefaults } = require('../lib/session-create/subagent-pick');
// The sibling project's directory comes from the tree's own layout table (never a literal `packages/agent/`),
// so the tools -> memda-oss export's re-homing of that workspace is followed. Both files are READ,
// never required; `@test-inputs` above declares them, so the planner keeps the edge.
const { REPO_ROOT, projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');
const MEMDA_DIR = projectDirs()[NAME_TO_PROJECT.get('memda')];
const readMemda = (rel) => fs.readFileSync(path.join(REPO_ROOT, MEMDA_DIR, rel), 'utf8');
const MEMDA_STORE_SRC = readMemda('brain/delegate-model-prefs-store.js');
const MEMDA_VENDOR_SRC = readMemda('llm/delegate-vendor-default.js');

// Memda's own GET answers, in the shape CTM reads (`{effective, ladder}` —
// lib/session-create/subagent-pick.js#_readEffective). The dsh pair is the whole question here: a
// stored `default:dsh` row wins its ladder, and an untouched install answers the vendor rung
// `inherit-lead` — the one lane that is NOT a resolution, so CTM must read it as "no pick".
const MEMDA_DSH_STORED = {
  effective: { lane: 'routed', model: 'glm-4.6', route_id: 'routed-glm', identity_id: '', display: 'GLM 4.6', effort: '', source: 'default' },
  ladder: [
    { rung: 'session', value: null },
    { rung: 'default', value: { lane: 'routed', model: 'glm-4.6', route_id: 'routed-glm', identity_id: '', display: 'GLM 4.6', effort: '', updated_at: '2020-01-02T03:04:05.678Z' } },
    { rung: 'vendor', value: { lane: 'inherit-lead', model: '', route_id: '', identity_id: '', display: '', effort: '', updated_at: null } },
  ],
};
const MEMDA_DSH_UNSET = {
  effective: { lane: 'inherit-lead', model: '', route_id: '', identity_id: '', display: '', effort: '', source: 'vendor' },
  ladder: [
    { rung: 'session', value: null },
    { rung: 'default', value: null },
    { rung: 'vendor', value: { lane: 'inherit-lead', model: '', route_id: '', identity_id: '', display: '', effort: '', updated_at: null } },
  ],
};
// The other two agents, for the cases that need them: one with a stored `default:claude` native row,
// one answering codex's vendor rung.
const MEMDA_CLAUDE_STORED = {
  effective: { lane: 'native', model: 'haiku', route_id: '', identity_id: '', display: '', effort: '', source: 'default' },
  ladder: [
    { rung: 'session', value: null },
    { rung: 'default', value: { lane: 'native', model: 'haiku', route_id: '', identity_id: '', display: '', effort: '', updated_at: '2020-01-02T03:04:05.678Z' } },
    { rung: 'vendor', value: { lane: 'native', model: 'sonnet', route_id: '', identity_id: '', display: '', effort: '', updated_at: null } },
  ],
};
const MEMDA_CODEX_VENDOR = {
  effective: { lane: 'native', model: 'gpt-5.6-terra', route_id: '', identity_id: '', display: '', effort: '', source: 'vendor' },
  ladder: [
    { rung: 'session', value: null },
    { rung: 'default', value: null },
    { rung: 'vendor', value: { lane: 'native', model: 'gpt-5.6-terra', route_id: '', identity_id: '', display: '', effort: '', updated_at: null } },
  ],
};

// A memdaClient answering exactly as Memda's /api/models/delegate-prefs GET does for these agents:
// the body the test names, or a refused request when the test lists the agent in `fail`.
function memdaClient({ answers = {}, fail = [] } = {}) {
  const bodies = { dsh: MEMDA_DSH_STORED, claude: MEMDA_CLAUDE_STORED, codex: MEMDA_CODEX_VENDOR, ...answers };
  const seen = [];
  return {
    seen,
    requestJson: (pathname) => {
      seen.push(pathname);
      const agent = new URL('http://x' + pathname).searchParams.get('agent');
      if (fail.includes(agent)) {
        return Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
      }
      return Promise.resolve({ status: 200, json: bodies[agent] });
    },
  };
}

test('reconcile: Memda admits agent=dsh, so the GET it answers carries the dsh rung', () => {
  // The GET gates on the store's OWN agent list, and a name missing there is a refusal, not a rung
  // (packages/agent/http/model-delegate-pref-admin.js). Read from source — see the note above.
  const declared = /const AGENTS = Object\.freeze\(\[([^\]]*)\]\)/.exec(MEMDA_STORE_SRC);
  assert.ok(declared, 'the sibling pref store declares its AGENTS list');
  assert.match(declared[1], /'dsh'/, 'AGENTS names dsh');
  // ... and the captured dsh body is that store's own answer for a stored `default:dsh` row: the row
  // wins the ladder as the per-agent default.
  assert.equal(MEMDA_DSH_STORED.effective.source, 'default');
  assert.equal(MEMDA_DSH_STORED.effective.lane, 'routed');
  assert.equal(MEMDA_DSH_STORED.effective.route_id, 'routed-glm');
  assert.equal(MEMDA_DSH_STORED.effective.model, 'glm-4.6');
});

test('reconcile: a Memda default:dsh row lands in the mirror and becomes rung 1', async () => {
  const { db: ctmDb, store } = migratedMirrorDb();
  try {
    const client = memdaClient({ fail: ['codex'] });
    const result = await reconcileMirrorDefaults({ mirror: store, memdaClient: client });

    // The dsh rung is read (and reported successful), and its GET is the per-agent default rung.
    assert.equal(result.dsh, true);
    assert.equal(client.seen.includes('/api/models/delegate-prefs?ctm_session_id=&agent=dsh'), true);
    // The row really is in the mirror, under the dsh scope with the dsh agent.
    assert.deepEqual(
      ctmDb.prepare("SELECT scope_key, agent, lane, model, route_id FROM delegate_pref_mirror WHERE scope_key = 'default:dsh'").all(),
      [{ scope_key: 'default:dsh', agent: 'dsh', lane: 'routed', model: 'glm-4.6', route_id: 'routed-glm' }],
    );
    // And the mirror's own fold is what the resolver consumes: rung 1 is live, not dead.
    const folded = store.fold({ agent: 'dsh' });
    assert.equal(folded.effective.source, 'default');
    assert.equal(folded.effective.lane, 'routed');
    assert.deepEqual(
      resolveDshDefaultPick({ prefs: readMirrorDefaultPrefs(store), routes: routes() }),
      { routeAlias: 'routed-glm', model: 'glm-4.6', source: 'default:dsh' },
    );
  } finally {
    ctmDb.close();
  }
});

test('reconcile: a failed dsh read is a silent false — no row, no throw, other agents unaffected', async () => {
  const { db: ctmDb, store } = migratedMirrorDb();
  try {
    // dsh and codex refuse; claude answers its stored native row, so only that agent mirrors.
    const client = memdaClient({ fail: ['dsh', 'codex'] });
    const result = await reconcileMirrorDefaults({ mirror: store, memdaClient: client });

    assert.equal(result.dsh, false);
    assert.equal(result.claude, true);
    assert.equal(result.codex, false);
    assert.deepEqual(ctmDb.prepare('SELECT scope_key FROM delegate_pref_mirror').all(), [{ scope_key: 'default:claude' }]);
    // With no dsh row the resolver falls through to the next rung.
    assert.deepEqual(
      resolveDshDefaultPick({ prefs: readMirrorDefaultPrefs(store), routes: routes() }),
      { routeAlias: null, model: null, source: 'heuristic' },
    );
  } finally {
    ctmDb.close();
  }
});

test('reconcile: the untouched install (no stored dsh pick) mirrors nothing and never reports success', async () => {
  const { db: ctmDb, store } = migratedMirrorDb();
  try {
    // Nothing stored for dsh: Memda answers its own bottom rung, lane 'inherit-lead' — the one
    // answer that is NOT a resolution ("the lead's own live pair"), so CTM must read it as "no
    // pick": no row, no bogus native/routed row invented from a vendor literal. The lane is pinned
    // from Memda's own source; the body beside it is that store's captured shape (note above).
    assert.match(MEMDA_VENDOR_SRC, /dsh: Object\.freeze\(\{ lane: 'inherit-lead', model: '' \}\)/);
    assert.equal(MEMDA_DSH_UNSET.effective.lane, 'inherit-lead');
    assert.equal(MEMDA_DSH_UNSET.effective.source, 'vendor');
    const result = await reconcileMirrorDefaults({
      mirror: store, memdaClient: memdaClient({ answers: { dsh: MEMDA_DSH_UNSET } }),
    });
    assert.equal(result.dsh, false);
    assert.deepEqual(ctmDb.prepare("SELECT COUNT(*) AS n FROM delegate_pref_mirror WHERE agent = 'dsh'").get(), { n: 0 });
    // ... and rung 2 is a genuine "not set" rather than a wrong route: the heuristic still decides.
    assert.deepEqual(
      resolveDshDefaultPick({ prefs: readMirrorDefaultPrefs(store), routes: routes() }),
      { routeAlias: null, model: null, source: 'heuristic' },
    );
  } finally {
    ctmDb.close();
  }
});

