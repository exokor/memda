'use strict';

// The delegate outcome row — one per launch,
// keyed
// `delegate|<task class>|<route>:<model>`.
//
// Two halves, both hermetic:
//
//   A. the REAL MCP dispatch (mcp-server.js's `handleMcpMessage` → `executeTool`) with three
//      module stubs seeded through require.cache — the CTM client (nothing opens a socket), the
//      brain (a bare handle for `delegate_model_prefs`), and loops/brain-write (the hook's write
//      seam, so the row the hook actually wrote is readable here). This is the launch path end to
//      end: the card is validated and forwarded on the CTM body, and the row it produces is
//      asserted field by field.
//
//   B. the store's delegate behaviour against a real in-memory SQLite brain
//      (brain/helper-rules-schema.js's ensureHelperRulesSchemaV3): the stats grouping,
//      the never-changes-state rule, the two-rows-per-worker close, and idempotency.
//
//   C. Schema v4: `ensureHelperRulesSchemaV4` is idempotent on a pre-v4 handle, seeds
//      `helper_rules.pv_version`, and is wired into both the ladder (107) and the ensures list.

const { test, before, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');

const Database = require('better-sqlite3');

const {
  ensureHelperRulesSchema,
  ensureHelperRulesSchemaV2,
  ensureHelperRulesSchemaV3,
  ensureHelperRulesSchemaV4,
  GRADER_MODEL_ALT_KEY,
  PV_VERSION_KEY,
  PV_VERSION_SEED,
} = require('../brain/helper-rules-schema');
const createMigrationsModule = require('../brain/migrations');
const { brainSchemaEnsures } = require('../brain/schema-ensures');
const { LABEL_VERSION } = require('../lib/helper-rules/label');
const {
  applyDelegateFacts,
  closeOutcomeByWorker,
  delegateFactCandidates,
  evaluateAndApply,
  readDelegateStats,
  readVerdictAgreement,
  recordOutcome,
  setProgramVerdict,
  updateDelegateFacts,
} = require('../lib/helper-rules/store');
const { evaluateCell } = require('../lib/helper-rules/evaluate');
// The daily refresh, driven here with an injected fetcher (no CTM).
const { runDelegateFactsRefresh } = require('../lib/helper-rules/delegate-facts-refresh');
const { PV_VERSION } = require('../lib/helper-rules/program-verdict');
// The in-process shape of the refresh, composed here rather than exported by the module: the module
// deliberately keeps NO store edge (see delegate-facts-refresh.js's tail note) so the scheduler
// worker-job direct-write gate does not resolve lib/helper-rules/store.js into its module set.
const DEFAULT_SINCE_DAYS = 7;
const DEFAULT_LIMIT = 200;
function refreshInProcess(d, { fetchFacts, now = Date.now(), sinceDays = DEFAULT_SINCE_DAYS, limit = DEFAULT_LIMIT } = {}) {
  if (!d || typeof d.prepare !== 'function' || typeof fetchFacts !== 'function') {
    return { scanned: 0, fetched: 0, changed: 0, closed: 0, failed: 0, labels: {} };
  }
  return runDelegateFactsRefresh({
    candidates: delegateFactCandidates(d, { nowMs: now, sinceDays, limit }),
    fetchFacts,
    applyPatches: (plans) => applyDelegateFacts(d, { patches: plans }),
  });
}
// The canonical ladder top, read from packages/shared/release-schema.json through its adapter, so a later
// bump does not have to touch this file (the pin below is about the CURRENT tail, not a migration).
const { releaseSchemaContract } = require('@memda/shared/release-contract');

// --- module stubs (installed BEFORE mcp-server is required) ------------------------------

const BRAIN_PATH = require.resolve('../brain');
const CTM_CLIENT_PATH = require.resolve('../memory/ctm-context-client');
const BRAIN_WRITE_PATH = require.resolve('../loops/brain-write');
// The hub-bridge client is stubbed for one reason only: its `hideTools` pool probe is awaited by
// `handleMcpMessage` before dispatch, and a unit test must never probe a live CTM.
const HUB_BRIDGE_PATH = require.resolve('../memory/hub-bridge-client');

const ROUTE = 'route-a';
const MODEL = 'model-a';
const CTM_SESSION_ID = 'w-1';
const INVOCATION_ID = 'inv-1';

const saved = {};
/** The delegate_model_prefs handle readLeadDelegatePrefs reads (no brain of its own). */
let prefsDb;
/** Every brainWrite call the hook made: [method, ...args]. */
let writes;
/** Every POST /api/sessions/delegate body the dispatch built. */
let delegateBodies;

before(() => {
  prefsDb = new Database(':memory:');
  // The prefs table is the ONLY thing the delegate path reads off the brain handle; the
  // migration helper is the schema's one owner, so the test does not restate its DDL.
  require('../brain/model-identity-migration').ensureModelIdentitySchema(prefsDb);

  saved.brain = require.cache[BRAIN_PATH];
  require.cache[BRAIN_PATH] = {
    id: BRAIN_PATH,
    filename: BRAIN_PATH,
    loaded: true,
    exports: {
      getDb: () => prefsDb,
      isDbOpen: () => true,
      getKv: () => null,
      logWrite: () => {},
    },
  };

  saved.ctm = require.cache[CTM_CLIENT_PATH];
  require.cache[CTM_CLIENT_PATH] = {
    id: CTM_CLIENT_PATH,
    filename: CTM_CLIENT_PATH,
    loaded: true,
    exports: {
      // The route listing `resolveDelegateArgs` resolves the explicit pair against.
      listWorkerRoutes: async () => ({
        providers: [{ id: ROUTE, name: 'route a', upstream_apis: ['anthropic-messages'], has_credential: true, enabled: true }],
        registryModels: [{ provider_id: ROUTE, model_id: MODEL, enabled: true }],
      }),
      delegateParent: async () => ({ parent_ctm_session_id: '', parent_resolution: 'unresolved' }),
      delegateAdmission: async () => null,
      modelAvailability: async () => null,
      delegateWorker: async (body) => {
        delegateBodies.push(body);
        return {
          ctm_session_id: CTM_SESSION_ID,
          delegation_invocation_id: INVOCATION_ID,
          route: body.route,
          model: body.model,
          agent: body.agent,
          harness: body.harness,
          worker_profile: body.worker_profile,
          rendered_brief_path: '/repo/.memda/brief.md',
          task: body.task,
        };
      },
      resumeWorker: async () => ({ ok: true }),
    },
  };

  saved.brainWrite = require.cache[BRAIN_WRITE_PATH];
  require.cache[BRAIN_WRITE_PATH] = {
    id: BRAIN_WRITE_PATH,
    filename: BRAIN_WRITE_PATH,
    loaded: true,
    exports: {
      brainWrite: (method, ...args) => {
        writes.push([method, ...args]);
        return Promise.resolve({ ok: true });
      },
    },
  };

  saved.hubBridge = require.cache[HUB_BRIDGE_PATH];
  require.cache[HUB_BRIDGE_PATH] = {
    id: HUB_BRIDGE_PATH,
    filename: HUB_BRIDGE_PATH,
    loaded: true,
    exports: {
      hideTools: async () => new Set(),
      boxContext: async () => null,
      callHubBridge: async () => null,
    },
  };
});

after(() => {
  for (const [path, module] of Object.entries({ brain: BRAIN_PATH, ctm: CTM_CLIENT_PATH, brainWrite: BRAIN_WRITE_PATH, hubBridge: HUB_BRIDGE_PATH })) {
    if (saved[path]) require.cache[module] = saved[path];
    else delete require.cache[module];
  }
  try { prefsDb.close(); } catch { /* expected: the in-memory handle may already be closed */ }
});

const mcpServer = require('../mcp-server');
const hook = require('../lib/helper-rules/lead-call-hook');

beforeEach(() => {
  hook._resetForTests();
  writes = [];
  delegateBodies = [];
});

/** One tools/call through the real dispatch. */
function callDelegate(args) {
  return mcpServer.handleMcpMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'memda_delegate_implementation', arguments: args },
  }, {});
}

/** The outcome rows the hook wrote, by kind. */
function rowsOfKind(kind) {
  return writes.filter(([method, payload]) => method === 'helperRulesRecordOutcome' && payload.kind === kind).map(([, payload]) => payload);
}

/** The error text of a refused call (the dispatch renders the throw as an isError result). */
function errorText(out) {
  assert.equal(out.response.result.isError, true, 'the call is refused');
  return out.response.result.content[0].text;
}

const BRIEF = '/repo/.memda/brief.md';

// --- A. the dispatch: the card is validated, forwarded, and becomes a row ----------------

test('a launch with a debug card forwards it and opens one delegate row', async () => {
  const out = await callDelegate({
    brief_path: BRIEF,
    cwd: '/repo',
    route: ROUTE,
    model: MODEL,
    route_reason: 'champion is throttled',
    task: { class: 'debug', size: 'M', risk: 'high', files: ['packages/agent/mcp-server.js'], summary: 'missing delegate row' },
  });

  assert.equal(out.response.result.isError, undefined, JSON.stringify(out.response.result));
  // The validated card and the override reason ride the explicit CTM body.
  assert.equal(delegateBodies.length, 1, 'exactly one CTM launch');
  assert.deepEqual(delegateBodies[0].task, {
    class: 'debug', size: 'M', risk: 'high', files: ['packages/agent/mcp-server.js'], summary: 'missing delegate row',
  });
  assert.equal(delegateBodies[0].route_reason, 'champion is throttled');
  // …and it rides the result too, so the hook never re-normalises.
  assert.deepEqual(out.response.result.structuredContent.task, delegateBodies[0].task);

  const rows = rowsOfKind('delegate');
  assert.equal(rows.length, 1, 'one launch, one delegate row');
  const row = rows[0];
  assert.equal(row.id, `${INVOCATION_ID}:delegate`);
  assert.equal(row.cell_key, `delegate|debug|${ROUTE}:${MODEL}`);
  assert.equal(row.decision, 'open');
  assert.equal(row.worker_id, CTM_SESSION_ID);
  assert.equal(row.route, ROUTE);
  assert.equal(row.model, MODEL);
  assert.equal(row.agent, 'claude');
  assert.equal(row.worker_profile, 'implementation');
  assert.equal(row.task_class, 'debug');
  assert.equal(row.task_size, 'M');
  assert.equal(row.task_risk, 'high');
  assert.equal(row.label_version, LABEL_VERSION);
  assert.equal(JSON.parse(row.facts_json).brief_path, '/repo/.memda/brief.md');
});

test('an implementation launch that names no card still opens a row (class defaults to implement)', async () => {
  const out = await callDelegate({ brief_path: BRIEF, cwd: '/repo', route: ROUTE, model: MODEL });
  assert.equal(out.response.result.isError, undefined);

  assert.equal(delegateBodies[0].task.class, 'implement', 'the profile default is forwarded, never undefined');
  const rows = rowsOfKind('delegate');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cell_key, `delegate|implement|${ROUTE}:${MODEL}`);
  assert.equal(rows[0].task_class, 'implement');
  assert.equal(rows[0].task_size, null);
  assert.equal(rows[0].task_risk, null);
});

test('a review worker writes its byte-identical explore row AND the delegate row', async () => {
  const out = await callDelegate({ brief_path: BRIEF, cwd: '/repo', route: ROUTE, model: MODEL, worker_profile: 'review' });
  assert.equal(out.response.result.isError, undefined);

  const explore = rowsOfKind('explore');
  assert.equal(explore.length, 1, 'the review worker still opens its explore row');
  assert.equal(explore[0].id, INVOCATION_ID, 'the explore row keeps the bare invocation id');
  assert.equal(explore[0].cell_key, 'explore|default|claude');
  assert.equal(explore[0].decision, 'open');
  assert.equal(explore[0].worker_id, CTM_SESSION_ID);

  const delegate = rowsOfKind('delegate');
  assert.equal(delegate.length, 1, '…and the launch opens its delegate row');
  assert.equal(delegate[0].id, `${INVOCATION_ID}:delegate`);
  assert.equal(delegate[0].cell_key, `delegate|explore|${ROUTE}:${MODEL}`, 'a card-less review launch reads as explore');
  assert.equal(delegate[0].worker_profile, 'review');
});

test("an invalid card is refused with task_invalid naming the field, and CTM is never called", async () => {
  const cases = [
    [{ class: 'refactor' }, 'class'],
    [{ class: 'debug', files: Array.from({ length: 33 }, (_, i) => `f${i}.js`) }, 'files'],
    [{ class: 'debug', summary: 'x'.repeat(121) }, 'summary'],
    [{ class: 'debug', files: ['../x'] }, 'files'],
    [{ class: 'debug', nod: 1 }, 'nod'],
  ];
  for (const [task, field] of cases) {
    const out = await callDelegate({ brief_path: BRIEF, cwd: '/repo', route: ROUTE, model: MODEL, task });
    assert.match(errorText(out), new RegExp(`task_invalid: ${field}\\b`), JSON.stringify(task));
  }
  assert.deepEqual(delegateBodies, [], 'a refused card launches nothing');
  assert.deepEqual(writes, [], 'and writes no row');
});

// --- B. the store: stats, the never-changes-state rule, the two-row close ----------------

let db;

beforeEach(() => {
  db = new Database(':memory:');
  // v1's DDL seeds kv_store, so it has to exist before the ensures run.
  db.exec('CREATE TABLE IF NOT EXISTS kv_store (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT \'\', updated_at TEXT NOT NULL DEFAULT (datetime(\'now\')))');
  ensureHelperRulesSchemaV3(db);
  // The close and refresh paths now write `verdict_json` in their own
  // UPDATE, so this fixture has to carry the v4 column — exactly what a live brain has after
  // migration 107. (The schema v4 idempotence test below still builds its own PRE-v4 handle to prove the ensure.)
  ensureHelperRulesSchemaV4(db);
});

// One handle per test, closed the moment the test ends (every connection is closed).
afterEach(() => {
  try { db.close(); } catch { /* expected: a setup failure may leave the handle already closed */ }
});

/**
 * One delegate row, recorded through the store's own owner path. The v3 rule's output is the
 * `label` column (`readDelegateStats` reads it, not `decision`), so a fixture that seeds an outcome
 * seeds both — the close path writes them equal, and this keeps the fixture the same shape.
 */
function delegateRow({ id, route, model, taskClass = 'debug', agent = 'claude', decision, label = decision, usd = null, generation = null, since = 0 }) {
  recordOutcome(db, {
    id,
    cell_key: `delegate|${taskClass}|${route}:${model}`,
    kind: 'delegate',
    decision,
    label,
    worker_id: id,
    route,
    model,
    agent,
    worker_profile: 'implementation',
    task_class: taskClass,
    task_size: null,
    task_risk: null,
    helper_usd: usd,
    facts_json: { generation, opened_at: 1770000000000 + since, terminal_at: 1770000100000 + since },
  });
}

test('readDelegateStats groups an 8-row fixture into per-(route, model) buckets', () => {
  delegateRow({ id: 'd1', route: ROUTE, model: MODEL, decision: 'accepted', usd: 0.10 });
  // The bucket comes from `label` now, never `decision` — this row is a v2-era row whose
  // stored decision still says `accepted` while the v3 rule reads the same facts as `reworked`.
  delegateRow({ id: 'd2', route: ROUTE, model: MODEL, decision: 'accepted', label: 'reworked', usd: 0.20, generation: 2 });
  delegateRow({ id: 'd3', route: ROUTE, model: MODEL, decision: 'failed', usd: null });
  delegateRow({ id: 'd4', route: ROUTE, model: MODEL, decision: 'accepted', usd: 0.30 });
  delegateRow({ id: 'd5', route: 'route-b', model: 'model-b', taskClass: 'census', decision: 'accepted', usd: 0.05 });
  delegateRow({ id: 'd6', route: 'route-b', model: 'model-b', taskClass: 'census', decision: 'redone', usd: 0.15 });
  delegateRow({ id: 'd7', route: 'route-b', model: 'model-b', taskClass: 'census', decision: 'accepted', usd: 0.25, generation: 1 });
  delegateRow({ id: 'd8', route: 'route-b', model: 'model-b', taskClass: 'census', decision: 'open', usd: 9.99 });

  const stats = readDelegateStats(db, { task_class: 'debug' });
  assert.deepEqual(stats, [
    { route: ROUTE, model: MODEL, n: 4, accepted: 2, reworked: 1, redone: 0, failed: 1, usd_p50: 0.2 },
  ]);

  const all = readDelegateStats(db, {});
  const byRoute = new Map(all.map((group) => [group.route, group]));
  assert.equal(byRoute.size, 2, 'the two route/model pairs are two groups');
  // d8 is 'open' -- an unfinished launch is not evidence, so it is in no bucket and no median.
  assert.deepEqual(byRoute.get('route-b'), { route: 'route-b', model: 'model-b', n: 3, accepted: 2, reworked: 0, redone: 1, failed: 0, usd_p50: 0.15 });

  // `harness` is the module's own name for the same filter.
  assert.deepEqual(readDelegateStats(db, { harness: 'codex' }), [], 'no codex rows in the fixture');
  assert.equal(readDelegateStats(db, { harness: 'claude' }).length, 2);
  // A handle with no schema at all (a brain predating v3) reads as "no stats", never a throw.
  const bare = new Database(':memory:');
  try {
    assert.deepEqual(readDelegateStats(bare, {}), []);
  } finally {
    bare.close();
  }
});

test('a delegate cell reports metrics and NEVER changes state', () => {
  const cellKey = `delegate|debug|${ROUTE}:${MODEL}`;
  const rows = Array.from({ length: 30 }, (_, i) => ({
    decision: 'failed', helper_usd: 0.01, facts_json: '{}', seq: i + 1,
  }));
  const verdict = evaluateCell({ cell_key: cellKey, kind: 'delegate', state: 'on' }, rows);
  assert.equal(verdict.state, 'on', 'no threshold demotes a delegate cell');
  assert.equal(verdict.reason, null);
  assert.deepEqual(verdict.metrics, { n: 30, accepted: 0, reworked: 0, redone: 0, failed: 30, usd_p50: 0.01, graded: 0, agreement: null, skipped_same_family: 0 }); // Calibration keys

  // The same through the store's own re-evaluation: 30 failed rows move no state and write no event.
  delegateRow({ id: 'x1', route: ROUTE, model: MODEL, decision: 'failed' });
  const applied = evaluateAndApply(db, cellKey);
  assert.equal(applied.state, 'on');
  assert.equal(applied.changed, false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM helper_rule_events').get().n, 0, 'no state event is ever written for a delegate cell');
});

test('one close call closes BOTH of a review worker\'s open rows and returns the explore row', () => {
  const openedAt = 1770000000000;
  recordOutcome(db, {
    id: INVOCATION_ID,
    cell_key: 'explore|default|claude',
    kind: 'explore',
    decision: 'open',
    worker_id: CTM_SESSION_ID,
    facts_json: { opened_at: openedAt, harness: 'claude-code', brief_path: BRIEF },
    label_version: LABEL_VERSION,
  });
  recordOutcome(db, {
    id: `${INVOCATION_ID}:delegate`,
    cell_key: `delegate|explore|${ROUTE}:${MODEL}`,
    kind: 'delegate',
    decision: 'open',
    worker_id: CTM_SESSION_ID,
    route: ROUTE,
    model: MODEL,
    agent: 'claude',
    worker_profile: 'review',
    task_class: 'explore',
    facts_json: { opened_at: openedAt, harness: 'claude-code', brief_path: BRIEF },
    label_version: LABEL_VERSION,
  });

  const result = closeOutcomeByWorker(db, CTM_SESSION_ID, {
    facts: {
      terminal_status: 'report_ready',
      report_source: 'report',
      report_citation_rows: 3,
      worker_spend_usd: 0.04,
      terminal_at: openedAt + 60000,
    },
    generation: 3,
  });

  // The grader's contract is untouched: the EXPLORE row's label is what comes back.
  assert.equal(result.closed, true);
  assert.equal(result.id, INVOCATION_ID);
  assert.equal(result.labelled.decision, 'handoff');

  const rows = db.prepare('SELECT id, kind, decision, label_version, facts_json FROM helper_outcomes ORDER BY id').all();
  assert.equal(rows.length, 2);
  const explore = rows.find((row) => row.kind === 'explore');
  const delegate = rows.find((row) => row.kind === 'delegate');
  assert.equal(explore.decision, 'handoff');
  assert.equal(explore.label_version, LABEL_VERSION);
  assert.equal(delegate.decision, 'reworked', 'generation 3 means the lead resumed it twice -- reworked, not accepted');
  assert.equal(delegate.label_version, LABEL_VERSION);
  // The resume depth belongs to the delegate row alone -- it is not leaking into the explore row.
  assert.equal(JSON.parse(delegate.facts_json).generation, 3);
  assert.equal('generation' in JSON.parse(explore.facts_json), false);

  // A second close is a no-op: both rows are shut.
  assert.deepEqual(closeOutcomeByWorker(db, CTM_SESSION_ID, { facts: {} }), { closed: false });
});

test('a resume depth of 2+ labels the delegate row reworked', () => {
  recordOutcome(db, {
    id: `${INVOCATION_ID}:delegate`,
    cell_key: `delegate|implement|${ROUTE}:${MODEL}`,
    kind: 'delegate',
    decision: 'open',
    worker_id: CTM_SESSION_ID,
    route: ROUTE,
    model: MODEL,
    worker_profile: 'implementation',
    task_class: 'implement',
    facts_json: { opened_at: 1770000000000, brief_path: BRIEF },
  });
  const result = closeOutcomeByWorker(db, CTM_SESSION_ID, {
    facts: { terminal_status: 'report_ready', terminal_at: 1770000600000 },
    generation: 2,
  });
  assert.equal(result.kind, 'delegate', 'a delegate-only close returns the delegate row');
  assert.equal(result.labelled.decision, 'reworked');
  assert.equal(readDelegateStats(db, {})[0].reworked, 1);
});

test('ensureHelperRulesSchemaV3 is idempotent', () => {
  const columnsOf = () => db.prepare('PRAGMA table_info(helper_outcomes)').all().map((row) => row.name);
  const before = columnsOf();
  ensureHelperRulesSchemaV3(db);
  ensureHelperRulesSchemaV3(db);
  assert.deepEqual(columnsOf(), before, 'a second and third run add nothing');
  for (const column of ['route', 'model', 'agent', 'worker_profile', 'task_class', 'task_size', 'task_risk', 'landed']) {
    assert.ok(before.includes(column), `helper_outcomes.${column} exists`);
  }
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_helper_outcomes_route_class'").get(), 'the stats index exists');
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'delegate_route_decisions'").get(), 'the route-decision table exists');
  const seeded = db.prepare('SELECT COUNT(*) AS n FROM kv_store WHERE key = ?').get(GRADER_MODEL_ALT_KEY).n;
  assert.equal(seeded, 1, 'the grader_model_alt seed is one row, re-seeded never duplicated');
});

// --- C. Schema v4 -------------------------------------------------------------------------

test('schema v4 idempotence — one verdict_json column, the pv_version seed, ladder 109, ensures order', () => {
  // A pre-v4 brain, in this file's own hermetic style: v1's DDL (it owns kv_store) plus the v2/v3
  // ensures, and NOT v4 — so `verdict_json` and the seed are genuinely absent and the ensure below
  // has something real to add. (A `cloneDb` handle is built by brain.initDb(), i.e. it already
  // walked the ladder to the tail and is post-v4; this file is also unit-tier, and requiring
  // '../brain' would reclassify it as integration — tools/classify-test-tier.js's heavy-require
  // signal — for no extra coverage.)
  const d = new Database(':memory:');
  try {
    d.exec('CREATE TABLE IF NOT EXISTS kv_store (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT \'\', updated_at TEXT NOT NULL DEFAULT (datetime(\'now\')))');
    ensureHelperRulesSchema(d);
    ensureHelperRulesSchemaV2(d);
    ensureHelperRulesSchemaV3(d);

    const columnsOf = () => d.prepare('PRAGMA table_info(helper_outcomes)').all();
    assert.ok(!columnsOf().some((row) => row.name === 'verdict_json'), 'the fixture must start pre-v4');
    assert.equal(d.prepare('SELECT COUNT(*) AS n FROM kv_store WHERE key = ?').get(PV_VERSION_KEY).n, 0, 'the fixture must start pre-v4');

    ensureHelperRulesSchemaV4(d);
    assert.equal(columnsOf().filter((row) => row.name === 'verdict_json').length, 1, 'exactly one verdict_json column');
    assert.equal(d.prepare('SELECT value FROM kv_store WHERE key = ?').get(PV_VERSION_KEY).value, PV_VERSION_SEED);
    assert.equal(d.prepare('SELECT value FROM kv_store WHERE key = ?').get(PV_VERSION_KEY).value, '1');

    // The second run is a no-op: the column probe skips the ALTER and INSERT OR IGNORE skips the
    // seed, so `PRAGMA table_info` is identical before and after it — on the pre-v4 handle just
    // upgraded and (same handle) on the already-post-v4 one.
    const afterFirst = JSON.stringify(columnsOf());
    ensureHelperRulesSchemaV4(d);
    assert.equal(JSON.stringify(columnsOf()), afterFirst, 'a second run changes nothing');
    assert.equal(d.prepare('SELECT COUNT(*) AS n FROM kv_store WHERE key = ?').get(PV_VERSION_KEY).n, 1, 'the seed is never duplicated');
  } finally {
    d.close();
  }

  // The ladder carries 107..the tail (the tail is SCHEMA_VERSION) and the fresh-install
  // ensures list runs v4 immediately after v3 — a fresh database is `baseline + stamp` and never
  // replays a body. (Migration 108 is floor, not tail; 109 is the github rebuild, 110 is
  // the memory-integrity step, 111 is the per-member memory-read ledger and 112 is the
  // jobs.placement + slack_cursors.gaps_json; the tail itself is read from the canonical metadata.)
  const mod = createMigrationsModule({});
  assert.equal(typeof mod.MIGRATIONS[107], 'function', 'migration 107 must exist');
  assert.equal(Math.max(...Object.keys(mod.MIGRATIONS).map(Number)), mod.SCHEMA_VERSION, 'the ladder tail must be SCHEMA_VERSION');
  assert.equal(mod.SCHEMA_VERSION, releaseSchemaContract().targets.memda);
  const labels = brainSchemaEnsures({ conversationProjectionV2: {}, ensureModelFactsSeeded: () => {}, ensureUsageSchema: () => {} })
    .map((entry) => entry.label);
  assert.equal(labels[labels.indexOf('helper-rules-schema-v3') + 1], 'helper-rules-schema-v4',
    'the v4 ensure runs immediately after v3 (the ALTER needs the table v1 created)');
});

// --- D. the program verdict --------------------------------------------------------------
//
// The program verdict: a deterministic, versioned literal written on every delegate row beside the
// facts it is computed from. Reported only — nothing here may move a cell state, a route or a
// champion, which is the second half of this section.

/** One OPEN delegate row, the state the close path expects to find. */
function openDelegateRow(id, { taskClass = 'implement', profile = 'implementation', route = ROUTE, model = MODEL, facts = {} } = {}) {
  recordOutcome(db, {
    id: `${id}:delegate`,
    cell_key: `delegate|${taskClass}|${route}:${model}`,
    kind: 'delegate',
    decision: 'open',
    worker_id: id,
    route,
    model,
    agent: 'claude',
    worker_profile: profile,
    task_class: taskClass,
    facts_json: { opened_at: 1770000000000, brief_path: BRIEF, ...facts },
  });
}

test('a delegate close freezes a versioned program verdict in the same UPDATE as its facts', () => {
  openDelegateRow('v-1');
  const result = closeOutcomeByWorker(db, 'v-1', {
    facts: {
      terminal_status: 'report_ready',
      report_source: 'report',
      report_citation_rows: 3,
      worker_spend_usd: 0.04,
      terminal_at: 1770000600000,
    },
    generation: 1,
  });

  assert.equal(result.kind, 'delegate');
  assert.equal(result.verdict.version, PV_VERSION);
  assert.equal(result.verdict.verdict, 'abstain', 'the CTM-only facts (lead edits, landing) are still unknown at close time');
  assert.equal(result.verdict.confidence, 0.5, 'terminal_ok + not_failed + first_try + report_evidence are the four known checks');
  assert.equal(result.verdict.checks.spend_sane, null, 'the store passes classUsdP95: null (no p95 for the class yet) — that is UNKNOWN, not a $0 budget');

  const stored = JSON.parse(db.prepare('SELECT verdict_json FROM helper_outcomes WHERE id = ?').get('v-1:delegate').verdict_json);
  assert.deepEqual(stored, result.verdict, 'the stored literal IS the returned one');
  assert.equal(stored.version, 1);
  assert.equal(Object.keys(stored.checks).length, 8, 'one entry per program, null when unknown');

  // The verdict is telemetry. The row it describes is the only thing that changed.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM helper_rule_events').get().n, 0);
  assert.equal(db.prepare('SELECT state FROM helper_rule_cells WHERE cell_key = ?').get(`delegate|implement|${ROUTE}:${MODEL}`).state, 'on');
});

test('setProgramVerdict writes the column and NOTHING else (it never re-evaluates a cell)', () => {
  openDelegateRow('v-2');
  const cellKey = `delegate|implement|${ROUTE}:${MODEL}`;
  evaluateAndApply(db, cellKey);
  const before = db.prepare('SELECT state, metrics_json FROM helper_rule_cells WHERE cell_key = ?').get(cellKey);

  const verdict = { verdict: 'pass', confidence: 0.88, checks: { terminal_ok: true }, version: PV_VERSION };
  assert.deepEqual(setProgramVerdict(db, 'v-2:delegate', verdict), { updated: true });
  assert.deepEqual(JSON.parse(db.prepare('SELECT verdict_json FROM helper_outcomes WHERE id = ?').get('v-2:delegate').verdict_json), verdict);

  // A verdict write is not an evaluation: the cell row is byte-identical, and no event was written.
  assert.deepEqual(db.prepare('SELECT state, metrics_json FROM helper_rule_cells WHERE cell_key = ?').get(cellKey), before);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM helper_rule_events').get().n, 0);
  assert.deepEqual(setProgramVerdict(db, 'no-such-row', verdict), { updated: false });
  assert.deepEqual(setProgramVerdict(db, '', verdict), { updated: false });
});

test('updateDelegateFacts recomputes the verdict, and a verdict-less row counts as changed', () => {
  openDelegateRow('v-3', { facts: { terminal_status: 'report_ready', report_source: 'report', report_citation_rows: 2, generation: 1, touched_paths_n: 2, lead_edits_overlap_n: 0 } });
  db.prepare('UPDATE helper_outcomes SET decision = ?, label = ?, label_version = ? WHERE id = ?').run('accepted', 'accepted', LABEL_VERSION, 'v-3:delegate');
  assert.equal(db.prepare('SELECT verdict_json FROM helper_outcomes WHERE id = ?').get('v-3:delegate').verdict_json, null, 'the fixture starts with no verdict (a pre-verdict row)');

  // An EMPTY patch: no fact moves, so the missing verdict is the only reason this is `changed`.
  const applied = updateDelegateFacts(db, 'v-3', {});
  assert.equal(applied.changed, true, 'a missing verdict is a change — that is what backfills existing rows');
  assert.equal(applied.verdict.version, PV_VERSION);
  assert.deepEqual(JSON.parse(db.prepare('SELECT verdict_json FROM helper_outcomes WHERE id = ?').get('v-3:delegate').verdict_json), applied.verdict);

  // Now the row has one: the same call is a no-op again.
  const again = updateDelegateFacts(db, 'v-3', {});
  assert.deepEqual(again, { changed: false, label: 'accepted', landed: null, found: true });
  // A row from an OLDER rule version counts as changed too.
  db.prepare('UPDATE helper_outcomes SET verdict_json = ? WHERE id = ?').run(JSON.stringify({ verdict: 'pass', version: 0 }), 'v-3:delegate');
  assert.equal(updateDelegateFacts(db, 'v-3', {}).changed, true);
  assert.equal(JSON.parse(db.prepare('SELECT verdict_json FROM helper_outcomes WHERE id = ?').get('v-3:delegate').verdict_json).version, PV_VERSION);
});

test('the daily refresh scans a complete row whose verdict is missing, then stops', async () => {
  const terminalAt = 1770000000000;
  const LANDING = Object.freeze({ job_id: 'job-1', state: 'landed', verdict: 'ok', tip: 'abc123', landed_at: terminalAt + 60000 });
  // Complete by every earlier rule: current label version, a known overlap count and a landing
  // record. Only the new `verdict_json IS NULL` clause can make it a candidate.
  recordOutcome(db, {
    id: 'v-4:delegate',
    cell_key: `delegate|implement|${ROUTE}:${MODEL}`,
    kind: 'delegate',
    decision: 'accepted',
    label: 'accepted',
    worker_id: 'v-4',
    route: ROUTE,
    model: MODEL,
    agent: 'claude',
    worker_profile: 'implementation',
    task_class: 'implement',
    label_version: LABEL_VERSION,
    facts_json: {
      opened_at: terminalAt - 60000,
      terminal_at: terminalAt,
      terminal_status: 'report_ready',
      report_source: 'report',
      report_citation_rows: 2,
      touched_paths_n: 2,
      lead_edits_overlap_n: 0,
      landing: { ...LANDING },
    },
  });

  const body = { ok: true, touched_paths_n: 2, touched_paths_sha: null, lead_edits_after_terminal_n: null, lead_edits_overlap_n: 0, landing: { ...LANDING } };
  const first = await refreshInProcess(db, { updateFacts: updateDelegateFacts, fetchFacts: async () => body, now: terminalAt });
  assert.equal(first.scanned, 1, 'scanned only because the verdict is missing');
  assert.equal(first.changed, 1);
  const stored = JSON.parse(db.prepare('SELECT verdict_json FROM helper_outcomes WHERE id = ?').get('v-4:delegate').verdict_json);
  assert.equal(stored.version, PV_VERSION);

  const second = await refreshInProcess(db, { updateFacts: updateDelegateFacts, fetchFacts: async () => body, now: terminalAt });
  assert.equal(second.scanned, 0, 'the backfilled row is not a candidate again — the page stays bounded');
});

test('100 verdict writes and 100 delegate closes leave every cell state untouched', () => {
  const cellKey = `delegate|implement|${ROUTE}:${MODEL}`;
  const otherCell = `delegate|census|${ROUTE}:${MODEL}`;
  evaluateAndApply(db, cellKey);
  evaluateAndApply(db, otherCell);
  const snapshot = () => db.prepare('SELECT cell_key, state, user_veto FROM helper_rule_cells ORDER BY cell_key').all();

  // 100 verdict writes on 100 delegate rows (the owner path the MCP worker drives).
  for (let i = 1; i <= 100; i += 1) {
    openDelegateRow(`vd-${i}`);
    assert.deepEqual(setProgramVerdict(db, `vd-${i}:delegate`, { verdict: i % 2 ? 'pass' : 'fail', confidence: 1, checks: {}, version: PV_VERSION }), { updated: true });
  }
  const afterWrites = snapshot();
  assert.deepEqual(afterWrites.map((row) => row.state), ['on', 'on'], 'no verdict write moves a cell');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM helper_rule_events').get().n, 0, 'and none writes a state event');

  // 100 closes through the store's own path: the delegate rule never demotes, whatever the facts.
  for (let i = 1; i <= 100; i += 1) {
    const closed = closeOutcomeByWorker(db, `vd-${i}`, {
      facts: { terminal_status: i % 3 === 0 ? 'failed' : 'report_ready', report_source: 'report', report_citation_rows: i % 4, terminal_at: 1770000600000 + i },
      generation: 1,
    });
    assert.equal(closed.kind, 'delegate');
    assert.equal(closed.cell.state, 'on');
  }
  assert.deepEqual(snapshot(), afterWrites, 'the same two cells, in the same state, after 100 closes');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM helper_rule_events').get().n, 0);
  assert.equal(db.prepare('SELECT state FROM helper_rule_cells WHERE cell_key = ?').get(cellKey).state, 'on');
});

test('MEMDA_HELPER_PROGRAM_VERDICT=0 writes no verdict on either path; unset is ON', async () => {
  openDelegateRow('v-5', { facts: { generation: 1, touched_paths_n: 2, lead_edits_overlap_n: 0 } });
  const closeFacts = { terminal_status: 'report_ready', report_source: 'report', report_citation_rows: 3, terminal_at: 1770000600000 };
  const verdictOf = (id) => db.prepare('SELECT verdict_json FROM helper_outcomes WHERE id = ?').get(id).verdict_json;

  process.env.MEMDA_HELPER_PROGRAM_VERDICT = '0';
  try {
    const closed = closeOutcomeByWorker(db, 'v-5', { facts: closeFacts, generation: 1 });
    assert.equal(closed.kind, 'delegate');
    assert.equal('verdict' in closed, false, 'a flagged-off close reports no verdict');
    assert.equal(verdictOf('v-5:delegate'), null, 'and writes no verdict_json at all (the column is not touched)');
    // The refresh path, with the flag off: a verdict-less row is NOT a candidate and writes nothing.
    assert.deepEqual(updateDelegateFacts(db, 'v-5', {}), { changed: false, label: 'accepted', landed: null, found: true });
    assert.equal(verdictOf('v-5:delegate'), null);
    // With the flag off, the reader reports no opinions at all (no threshold, no crash).
    assert.deepEqual(readVerdictAgreement(db, { sinceDays: 30 }).with_verdict, 0);
  } finally {
    delete process.env.MEMDA_HELPER_PROGRAM_VERDICT;
  }

  // Unset means ON (the source default): the same write now carries the verdict.
  openDelegateRow('v-6', { facts: { generation: 1, touched_paths_n: 2, lead_edits_overlap_n: 0 } });
  const on = closeOutcomeByWorker(db, 'v-6', { facts: closeFacts, generation: 1 });
  assert.equal(on.verdict.version, PV_VERSION);
  assert.notEqual(verdictOf('v-6:delegate'), null);
  assert.equal(updateDelegateFacts(db, 'v-6', {}).changed, false, 'the verdict is already there');
});

test('readVerdictAgreement reports the verdict against the label and the grader, window-wide', () => {
  assert.deepEqual(readVerdictAgreement(new Database(':memory:')), { rows: 0, with_verdict: 0, pass: 0, fail: 0, abstain: 0, vs_label: { n: 0, agree: 0 }, vs_grade: { n: 0, agree: 0 } });
  assert.deepEqual(readVerdictAgreement(null), { rows: 0, with_verdict: 0, pass: 0, fail: 0, abstain: 0, vs_label: { n: 0, agree: 0 }, vs_grade: { n: 0, agree: 0 } });

  const seed = (id, verdict, { label, landed = 0, sufficient } = {}) => {
    recordOutcome(db, {
      id, cell_key: `delegate|implement|${ROUTE}:${MODEL}`, kind: 'delegate', decision: label ?? 'open',
      label: label ?? null, landed, worker_id: id, route: ROUTE, model: MODEL, agent: 'claude',
      worker_profile: 'implementation', task_class: 'implement',
      facts_json: { terminal_status: 'report_ready', terminal_at: Date.now() },
    });
    if (verdict) db.prepare('UPDATE helper_outcomes SET verdict_json = ? WHERE id = ?').run(JSON.stringify(verdict), id);
    if (sufficient !== undefined) db.prepare('UPDATE helper_outcomes SET grade_json = ? WHERE id = ?').run(JSON.stringify({ sufficient }), id);
  };

  seed('a-1', { verdict: 'pass', version: PV_VERSION }, { label: 'accepted', sufficient: true });   // agrees twice
  seed('a-2', { verdict: 'pass', version: PV_VERSION }, { label: 'redone', sufficient: false });   // disagrees twice
  seed('a-3', { verdict: 'abstain', version: PV_VERSION }, { label: 'accepted' });                 // no opinion: counted as abstain only
  seed('a-4', { verdict: 'fail', version: PV_VERSION }, { label: 'failed', landed: 1, sufficient: true }); // pass? no -> disagrees on label, agrees on grade
  seed('a-5', null, { label: 'accepted' });                                                        // no verdict: rows only

  // vs_label covers the FOUR rows holding both a parsed verdict and a measured label (a-5 has no
  // verdict): only a-1 agrees (`pass` + an accepted label). vs_grade covers the three with a parsed
  // boolean `sufficient`: again only a-1 agrees, since a-3 abstains and a-4's `fail` is not `true`.
  assert.deepEqual(readVerdictAgreement(db, { sinceDays: 30 }), {
    rows: 5, with_verdict: 4, pass: 2, fail: 1, abstain: 1,
    vs_label: { n: 4, agree: 1 }, vs_grade: { n: 3, agree: 1 },
  });
  // The window is a UTC-day floor, clamped at 0 — a negative window means "today", not "nothing", so
  // the five rows seeded just now are still inside it.
  assert.equal(readVerdictAgreement(db, { sinceDays: -1 }).rows, 5);
  assert.equal(readVerdictAgreement(db, { sinceDays: 0 }).rows, 5);
  // …and a row older than the window drops out of it (the window is real, not decorative).
  db.prepare('UPDATE helper_outcomes SET created_at = ? WHERE id = ?').run('2020-01-01 00:00:00', 'a-5');
  assert.equal(readVerdictAgreement(db, { sinceDays: 30 }).rows, 4);
  assert.equal(readVerdictAgreement(db, { sinceDays: 30 }).with_verdict, 4);
});
