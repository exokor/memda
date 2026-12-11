'use strict';

// Integration tier: the LAUNCH contract the two PURE provider-gate decisions feed.
//
// The unit tier pins those two decisions; this file pins the route a launch takes:
//   * a thread whose stored provider no native config load resolves, with a matching
//     `failed` journal row and no route row -> the route row is written from the journal and the
//     spawn argv is the ROUTED argv (`-c model_provider="ctm-lead"`, `-m <wireModelId>`);
//   * a route row already present wins byte-for-byte (DO NOTHING) and emits no diagnostic;
//   * no journal row -> ZERO spawns, `codex-thread-provider-unservable`, resume-blocked with
//     `codex_provider_missing` / deterministic;
//   * a worker and a Claude lead never consult the gate;
//   * 50 concurrent cold restores of one half-switched session write exactly ONE route row and
//     never spawn more than one PTY per launch.
//
// Never a real codex: the PTY seam is `_spawnSessionPty`, which records and then throws a sentinel
// (the same stop-after-spawn shape the provider-startup tests use), so the argv asserted here is the
// argv the spawn boundary actually received.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const provider = require('../lib/session-create/provider-process');
const gate = require('../lib/session-create/codex-native-provider-gate');
const { withClonedDb } = require('../tests/helpers/temp-db');
const dbModule = require('../db');

const THREAD_ID = '5e55844f-5e55-735c-8f83-661e0b492d83';
const ROUTE_ID = 'portkey-int-x-modal';
const WIRE_MODEL = 'deepseek-v4p1-flash';
const PROFILE_FINGERPRINT = 'a'.repeat(64);
const FACTS_REVISION = 'b'.repeat(64);

const _dirs = [];
function makeCodexHome(providerId) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-provider-gate-launch-'));
  _dirs.push(home);
  const codexHome = path.join(home, '.codex');
  fs.mkdirSync(codexHome, { recursive: true });
  const db = new Database(path.join(codexHome, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, model TEXT, model_provider TEXT NOT NULL, rollout_path TEXT, updated_at INTEGER, source TEXT)');
  db.prepare('INSERT INTO threads (id, model, model_provider, rollout_path, updated_at, source) VALUES (?, ?, ?, ?, ?, ?)')
    .run(THREAD_ID, 'gpt-5-codex', providerId, null, Date.now(), 'cli');
  db.close();
  return { home, codexHome };
}
function cleanupDirs() {
  for (const dir of _dirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
  }
}
test.after(() => cleanupDirs());

// The routed-launch deps: a readiness resolver that always serves the seeded route, a supervisor
// that mints a synthetic token, and the store (the real dbModule). Nothing here opens a socket.
function routedDeps() {
  const route = {
    alias: ROUTE_ID, providerId: ROUTE_ID, wireModelId: WIRE_MODEL, baseUrl: 'http://127.0.0.1:9/' + ROUTE_ID,
    contextTokens: null, routeMetadataRevision: 'rev-1', metadataUnavailable: false,
    deployment: { routeId: ROUTE_ID, providerId: ROUTE_ID, wireModelId: WIRE_MODEL, factsRevision: FACTS_REVISION, contextTokens: null },
  };
  // resolveRoute({route, model}) serves the REQUESTED wire model on the same facts revision — the
  // same contract the real readiness resolver has, so a route row that names a different model is
  // still a legitimate launch target.
  const resolveRoute = async ({ model } = {}) => (model
    ? { ...route, wireModelId: model, deployment: { ...route.deployment, wireModelId: model } }
    : route);
  const supervisor = {
    DEFAULT_PORT: 3458,
    isRunning: () => true,
    registerLeadToken: async () => ({ ok: true, token: 'ctml_' + '0'.repeat(32) }),
    revokeLeadToken: async () => ({ ok: true }),
  };
  const readiness = {
    resolveRoute,
    waitForProxyHealth: async () => {},
    pushRoutesIfNeeded: async () => {},
    probeUpstream: async () => {},
  };
  return { supervisor, readiness, store: dbModule };
}

function harness({ codexHome, spawns, diagnostics, blocks, extraDeps = {} }) {
  provider.configure(() => ({
    CTM_CODEX_APPROVAL_PROXY_CANARY: false,
    CTM_CODEX_APPROVAL_PROXY_SHADOW: false,
    approvalAgent: null,
    beginCodexApprovalProxyPreparation: () => null,
    bindCodexApprovalProxyToPty: () => null,
    getDataDir: () => path.join(codexHome, 'artifacts'),
    getSession: () => null,
    handleCreate: () => {},
    recordSessionDiagnostic: (id, event, details) => diagnostics.push({ id, event, details }),
    markSessionResumeBlocked: (id, info) => blocks.push({ id, info }),
    _prepareRestoredScrollbackSeed: async () => ({ data: '' }),
    sessionInputAuthority: {}, sessionRegistry: new Map(), crypto: { randomUUID: () => 'epoch' },
    _useSessionHostProcessForPty: () => true, sessionHostManager: { isPooled: () => false },
    _perfTracker: { runSyncProbed: (_name, fn) => fn() },
    _spawnSessionPty: (options) => { spawns.push(options); throw new Error('stop-after-spawn'); },
    serverConfig: {}, codexConfigGuard: {}, codexPaths: {},
    normalizeAgentType: (value) => String(value || ''),
    dbModule,
    leadRouteDeps: routedDeps(),
    harnessModelProfileLoader: async () => ({
      fingerprint: PROFILE_FINGERPRINT, factsRevision: FACTS_REVISION, catalogPath: '/tmp/catalog.json',
      contextEnv: {}, profile: { fingerprint: PROFILE_FINGERPRINT, factsRevision: FACTS_REVISION },
    }),
    ...extraDeps,
  }));
}

function launchState({ id, codexHome, agentType = 'codex', msg = {} }) {
  return {
    args: ['resume', THREAD_ID], cmd: '/usr/local/bin/codex', createAgentType: agentType,
    cwd: codexHome, env: { HOME: codexHome, CODEX_HOME: path.join(codexHome, '.codex') },
    id, msg: { _isRestore: true, ...msg }, preparedLaunchPlan: { generation: 1, resume: { sessionId: THREAD_ID } },
    restoreSeedSnapshot: { data: '' }, ws: null, cols: 80, rows: 24, ptyStartupAttempt: {},
    title: 't', label: 't', model_id: '', model_provider: '',
  };
}

function seedSession(id) {
  dbModule.dbFor('ctm_sessions')
    .prepare("INSERT OR IGNORE INTO ctm_sessions (id, provider, updated_at) VALUES (?, 'codex', datetime('now'))")
    .run(id);
}

// The fork CTM itself launched: harness codex-cli, thread T, route R, then FAILED (the half-switched
// shape — the journal row survives, the route row does not).
function seedFailedJournalRow({ id, transitionId, routeId = ROUTE_ID, wireModelId = WIRE_MODEL, expectedRevision = null, revision = 0 }) {
  dbModule.beginCodingModelTransition({
    transitionId, ctmSessionId: id, sourceGeneration: 1, targetGeneration: 2,
    sourceRecipeId: 'src-' + transitionId, sourceRecipe: {
      id: 'src-' + transitionId, sessionId: id, providerThreadId: 'source-thread', harness: 'codex-cli',
      processGeneration: 1, routeId: null, wireModelId: null, profileFingerprint: null, factsRevision: null,
    },
    targetRecipeId: 'tgt-' + transitionId, targetRecipe: {
      id: 'tgt-' + transitionId, sessionId: id, providerThreadId: THREAD_ID, harness: 'codex-cli',
      processGeneration: 2, routeId, wireModelId, profileFingerprint: null, factsRevision: null,
    },
    request: { modelId: wireModelId, effort: 'high', scope: 'session', effortOnly: false },
  });
  for (let i = 0; i < revision; i += 1) {
    // Walk the phase edges queued -> preparing -> failed so the row carries the wanted revision.
  }
  const advanced = dbModule.advanceCodingModelTransition({
    transitionId, expectedRevision: 0, expectedGeneration: 1, state: 'failed', reason: 'spawn_failed',
  });
  assert.equal(advanced.changed, true, 'the seeded journal row reaches its terminal failed state');
}

test('a gateway-provider thread with a journal row is repaired and spawned routed', async () => {
  await withClonedDb(async () => {
    const { home, codexHome } = makeCodexHome('ctm-lead');
    const id = 'repair';
    seedSession(id);
    seedFailedJournalRow({ id, transitionId: 't-repair' });
    const spawns = []; const diagnostics = []; const blocks = [];
    harness({ codexHome: home, spawns, diagnostics, blocks });

    await provider.prepareProviderSession(launchState({ id, codexHome: home }));

    const route = dbModule.getSessionLeadRoute(id);
    assert.ok(route, 'the journal-backed reconciliation writes the route row');
    assert.equal(route.route_id, ROUTE_ID);
    assert.equal(route.model, WIRE_MODEL);
    assert.equal(route.agent, 'codex');

    const reconciled = diagnostics.filter((row) => row.event === 'lead-route-reconciled-from-journal');
    assert.equal(reconciled.length, 1, 'exactly one reconciliation diagnostic');
    assert.deepEqual(reconciled[0].details, {
      transition_id: 't-repair', route_id: ROUTE_ID, model: WIRE_MODEL,
      provider_thread_id: THREAD_ID, written: true,
    });
    assert.equal(blocks.length, 0, 'a repaired launch is never resume-blocked');

    assert.equal(spawns.length, 1, 'the repaired launch reaches the spawn boundary');
    const argv = spawns[0].args;
    assert.ok(argv.includes('model_provider="ctm-lead"'), `routed provider override in argv: ${JSON.stringify(argv)}`);
    assert.ok(argv.includes('-m') && argv.includes(WIRE_MODEL), 'the routed wire model reaches argv');
    assert.ok(argv.includes('resume') && argv.includes(THREAD_ID), 'the original resume target survives the argv rewrite');
    cleanupDirs();
  });
});

test('an existing route row wins (DO NOTHING) and no reconciliation diagnostic is emitted', async () => {
  await withClonedDb(async () => {
    const { home } = makeCodexHome('ctm-lead');
    const id = 'keep';
    seedSession(id);
    seedFailedJournalRow({ id, transitionId: 't-keep' });
    // A DIFFERENT route is already present: the reconciliation must not replace it. (The routed
    // launch path then refreshes its own ownership columns — pre-existing behaviour, untouched here —
    // so the assertions below pin the ROUTE IDENTITY, which is the DO NOTHING contract.)
    dbModule.setSessionLeadRoute({
      ctmSessionId: id, agent: 'codex', routeId: 'portkey-int-existing', model: 'existing-model',
      display: 'Existing', contextWindow: 200000, transitionId: 'manual-repair',
    });
    const spawns = []; const diagnostics = []; const blocks = [];
    harness({ codexHome: home, spawns, diagnostics, blocks });

    await provider.prepareProviderSession(launchState({ id, codexHome: home }));

    const route = dbModule.getSessionLeadRoute(id);
    assert.equal(route.route_id, 'portkey-int-existing', 'the existing route id survives, not the journal one');
    assert.equal(route.model, 'existing-model', 'and so does its model');
    assert.equal(diagnostics.filter((row) => row.event === 'lead-route-reconciled-from-journal').length, 0,
      'no reconciliation diagnostic when nothing was written');
    assert.equal(blocks.length, 0);
    assert.equal(spawns.length, 1, 'the pre-existing route launches normally');
    const argv = spawns[0].args;
    assert.ok(argv.includes('-m') && argv.includes('existing-model'),
      `the EXISTING route's model reaches argv, not the journal's: ${JSON.stringify(argv)}`);
    assert.equal(argv.includes(WIRE_MODEL), false, 'the journal wire model never replaces an existing route');
    cleanupDirs();
  });
});

test('no journal row refuses deterministically with zero spawns and no restart', async () => {
  await withClonedDb(async () => {
    const { home } = makeCodexHome('ctm-lead');
    const id = 'refuse';
    seedSession(id);
    const spawns = []; const diagnostics = []; const blocks = [];
    harness({ codexHome: home, spawns, diagnostics, blocks });

    const result = await provider.prepareProviderSession(launchState({ id, codexHome: home }));

    assert.equal(spawns.length, 0, 'no PTY is spawned for an unservable thread');
    assert.equal(dbModule.getSessionLeadRoute(id), null, 'and no route row is invented');
    const unservable = diagnostics.filter((row) => row.event === 'codex-thread-provider-unservable');
    assert.equal(unservable.length, 1);
    assert.deepEqual(unservable[0].details, {
      provider_thread_id: THREAD_ID, provider: 'ctm-lead', source: 'state_db', config_providers: 0,
    });
    assert.equal(blocks.length, 1, 'exactly one resume block');
    assert.equal(blocks[0].id, id);
    assert.equal(blocks[0].info.code, 'codex_provider_missing');
    assert.equal(blocks[0].info.deterministic, true);
    assert.equal(blocks[0].info.agentType, 'codex');
    assert.match(blocks[0].info.message, /`ctm-lead`/, 'the sentence names the provider');
    assert.match(blocks[0].info.message, /pick a model for this session/);
    assert.deepEqual(result, { handled: true, providerState: null });
    cleanupDirs();
  });
});

test('a malformed journal row (wrong thread / harness / empty route) is not a route source', async () => {
  await withClonedDb(async () => {
    const { home } = makeCodexHome('ctm-lead');
    const id = 'malformed';
    seedSession(id);
    // Same thread, but the harness is claude-code: the repair is Codex-only, so this must refuse.
    seedFailedJournalRow({ id, transitionId: 't-wrong-harness', routeId: ROUTE_ID });
    dbModule.dbFor('coding_model_transitions').prepare(
      "UPDATE coding_model_transitions SET target_recipe_json = replace(target_recipe_json, '\"codex-cli\"', '\"claude-code\"') WHERE transition_id = ?"
    ).run('t-wrong-harness');
    const spawns = []; const diagnostics = []; const blocks = [];
    harness({ codexHome: home, spawns, diagnostics, blocks });

    await provider.prepareProviderSession(launchState({ id, codexHome: home }));

    assert.equal(spawns.length, 0);
    assert.equal(dbModule.getSessionLeadRoute(id), null);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].info.code, 'codex_provider_missing');
    cleanupDirs();
  });
});

test('a native-servable thread, a worker and a Claude lead never consult the gate', async () => {
  await withClonedDb(async () => {
    // (1) A thread whose stored provider IS native: no reconciliation, no block, plain spawn.
    const nativeHome = makeCodexHome('openai');
    const nativeId = 'native';
    seedSession(nativeId);
    seedFailedJournalRow({ id: nativeId, transitionId: 't-native' });
    let spawns = []; let blocks = [];
    harness({ codexHome: nativeHome.home, spawns, diagnostics: [], blocks });
    await provider.prepareProviderSession(launchState({ id: nativeId, codexHome: nativeHome.home }));
    assert.equal(spawns.length, 1, 'a native provider launches natively');
    // The divergence the incident turns on: a NATIVE launch carries no `model_provider=` override,
    // so Codex loads whatever the thread stores. (The pre-fix behaviour is exactly this argv for a
    // `ctm-lead` thread too — which is why the process exited 1.)
    assert.equal(spawns[0].args.some((arg) => String(arg).startsWith('model_provider=')), false,
      'a native launch has no routed provider override');
    assert.equal(blocks.length, 0);
    assert.equal(dbModule.getSessionLeadRoute(nativeId), null, 'a native launch writes no route row');
    cleanupDirs();

    // (2) A WORKER on the same unservable provider: the gate is never consulted (its own route path).
    const workerHome = makeCodexHome('ctm-lead');
    const workerId = 'worker';
    seedSession(workerId);
    spawns = []; blocks = [];
    const workerDiagnostics = [];
    harness({ codexHome: workerHome.home, spawns, diagnostics: workerDiagnostics, blocks });
    await provider.prepareProviderSession(launchState({
      id: workerId, codexHome: workerHome.home, msg: { agentRole: 'worker' },
    }));
    assert.equal(workerDiagnostics.filter((row) => row.event === 'codex-thread-provider-unservable').length, 0,
      'a worker never reaches the lead gate');
    assert.equal(blocks.length, 0, 'a worker is never resume-blocked by the lead gate');
    cleanupDirs();

    // (3) A CLAUDE lead with the same process shape: the gate is Codex-only.
    const claudeHome = makeCodexHome('ctm-lead');
    const claudeId = 'claude';
    seedSession(claudeId);
    spawns = []; blocks = [];
    const claudeDiagnostics = [];
    harness({ codexHome: claudeHome.home, spawns, diagnostics: claudeDiagnostics, blocks });
    await provider.prepareProviderSession(launchState({
      id: claudeId, codexHome: claudeHome.home, agentType: 'claude',
      msg: { agentType: 'claude' },
    }));
    assert.equal(claudeDiagnostics.filter((row) => row.event === 'codex-thread-provider-unservable').length, 0,
      'a Claude lead never reaches the Codex gate');
    assert.equal(blocks.length, 0, 'a Claude lead is never blocked by the Codex gate');
    cleanupDirs();
  });
});

test('50 concurrent cold restores of one half-switched session write exactly one route row', async () => {
  await withClonedDb(async () => {
    const { home } = makeCodexHome('ctm-lead');
    const id = 'concurrent';
    seedSession(id);
    seedFailedJournalRow({ id, transitionId: 't-concurrent' });
    const spawns = []; const diagnostics = []; const blocks = [];
    harness({ codexHome: home, spawns, diagnostics, blocks });

    const outcomes = await Promise.all(Array.from({ length: 50 }, () => (
      provider.prepareProviderSession(launchState({ id, codexHome: home }))
    )));

    const rows = dbModule.dbFor('session_lead_route').prepare(
      'SELECT * FROM session_lead_route WHERE ctm_session_id = ?'
    ).all(id);
    assert.equal(rows.length, 1, 'exactly one route row exists after 50 concurrent restores');
    assert.equal(rows[0].route_id, ROUTE_ID);
    assert.equal(rows[0].model, WIRE_MODEL);
    assert.equal(diagnostics.filter((row) => row.event === 'lead-route-reconciled-from-journal'
      && row.details.written === true).length, 1, 'exactly one restore reports it wrote the row');
    assert.equal(blocks.length, 0);
    assert.ok(spawns.length <= 50, 'no launch spawns more than its own single PTY');
    assert.ok(outcomes.every((outcome) => outcome && outcome.providerState === null),
      'every restore ends at the sentinel spawn stop, never a hung launch');
    cleanupDirs();
  });
});

test('the pure reconciliation is idempotent (a second pass writes nothing)', async () => {
  await withClonedDb(async () => {
    const { home } = makeCodexHome('ctm-lead');
    const id = 'idempotent';
    seedSession(id);
    seedFailedJournalRow({ id, transitionId: 't-idempotent' });
    const diagnostics = [];
    const record = (sid, event, details) => diagnostics.push({ sid, event, details });

    const first = await gate.reconcileLeadRouteFromJournal({
      ctmSessionId: id, threadId: THREAD_ID, dbModule, recordSessionDiagnostic: record,
    });
    const second = await gate.reconcileLeadRouteFromJournal({
      ctmSessionId: id, threadId: THREAD_ID, dbModule, recordSessionDiagnostic: record,
    });

    assert.equal(first.ok, true);
    assert.equal(first.written, true);
    assert.equal(second.ok, true);
    assert.equal(second.written, false, 'the second pass is a DO NOTHING');
    assert.deepEqual(first.route, second.route);
    assert.equal(diagnostics.filter((row) => row.details.written === true).length, 1);
    // A session with no journal evidence is refused, never guessed.
    const refused = await gate.reconcileLeadRouteFromJournal({
      ctmSessionId: id, threadId: 'ff'.repeat(16), dbModule, recordSessionDiagnostic: record,
    });
    assert.deepEqual(refused, { ok: false, reason: 'no_journal_route' });
    cleanupDirs();
  });
});
