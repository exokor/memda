'use strict';

// The router itself (memory/task-router.js) and the two places it is consumed —
// lib/agent-memory-tools.js#executeRecall (the recall recipe + the optional `route` response field)
// and mcp-server/parts/04-evidence-from.js#buildPostflightCheck (the owner-prose check warning).
//
//   With no thresholds in kv every decision is source 'v1' — the recall is unchanged
//   40 owner_prose + 40 code examples + thresholds: a doc-link email prompt routes
//          owner_prose by kNN and the recall carries the owner-voice recipe while v1 reads prose/repo
//   A short follow-up after an owner_prose turn routes `sticky`
//   An embed slower than budgetMs abstains, and the decision lands within budgetMs + 50 ms
//   An owner_prose turn without memda_writing_check is WARNED about in the postflight
//   The CTM broker records the response's route/v1 decision in the ledger, and an older
//          Memda response (no `route`) leaves behaviour exactly as it was
//
// Everything is a temp file under os.tmpdir(): no live ~/.memda database, no port, no server, no
// sleep. Text and ids are invented. The fake embeddings object is the whole seam — no embedder, no
// sqlite-vec and no Ollama is involved; its distances follow the real store's convention
// (`||a-b||` on L2-normalised rows, so `1 - d²/2` is the exact cosine — see route-knn.js).

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');

const taskRouter = require('../memory/task-router');
const routeKnn = require('../memory/route-knn');
const { THRESHOLDS_KV_KEY } = require('../memory/router-calibration');
const queryEmbedCache = require('../lib/query-embed-cache');
const { classifyJobKind } = require('@memda/shared/job-kind');
// Drives CTM's broker, which is a sibling project. The directory NAME is never spelled here:
// it comes from the layout table (tools/lib-repo-layout.js projectDirs), the same form
// tests-integration/job-placement.test.js uses for acorn.
const { projectDirs } = require('../../../tools/lib-repo-layout');
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const brokerModule = require(path.join(REPO_ROOT, projectDirs(REPO_ROOT).ctm, 'lib', 'agent-memory-broker'));

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'task-router-'));
const NOW_MS = Date.parse('2026-11-16T12:00:00.000Z');
const DIMS = 8;
const OWNER_AXIS = 0;
const CODE_AXIS = 1;
const EXAMPLE_COUNT = 40;
const THRESHOLDS = { owner_prose: 0.55, code: 0.6 };

// The observation this suite exists for: a doc-link email prompt v1 reads as prose/repo (the
// `repo_prose` cue fires on the `docs/` path), so v1's answer is "a repo doc" — which is exactly the
// reading the calibrated router corrects once the owner's own labelled turns are visible.
const DOC_LINK_EMAIL_PROMPT = 'help me prepare an announcement email here: docs/announcement.md';
const FOLLOW_UP = 'format looks very bad, improve it';

// --- deterministic fixture vectors (identical on every run; Math.random is never used) ----------

function lcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function clusterVector(axis, jitter, next) {
  const vector = new Array(DIMS).fill(0);
  vector[axis] = 1;
  for (let index = 0; index < DIMS; index += 1) vector[index] += (next() - 0.5) * 2 * jitter;
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  return vector.map((value) => value / norm);
}

function l2Distance(a, b) {
  let sum = 0;
  for (let index = 0; index < a.length; index += 1) sum += (a[index] - b[index]) ** 2;
  return Math.sqrt(sum);
}

/**
 * The fake embeddings seam: `searchSimilarMemories` answers from ONE literal vector map with the
 * real store's L2 convention, and `computeEmbedding` returns the query's own vector.
 */
function makeFakeEmbeddings(vectors, { queryVector = null, embedDelayMs = 0, embedNever = false } = {}) {
  return {
    getModelConfig: () => ({ name: 'fixture-embed', key: 'fixture', quantize: null, dimensions: DIMS }),
    getEntityVector: (id) => vectors.get(String(id)) || null,
    computeEmbedding() {
      if (embedNever) return new Promise(() => {});
      const vector = queryVector || clusterVector(OWNER_AXIS, 0, lcg(101));
      if (!embedDelayMs) return Promise.resolve(vector);
      // unref'd: the router has already abstained by then, and a live timer must not hold the test
      // process open past its own deadline.
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(vector), embedDelayMs);
        timer.unref?.();
      });
    },
    searchSimilarMemories(query, limit = 10, filters = {}) {
      const rows = [];
      for (const [id, vector] of vectors) {
        if (filters.source && filters.source !== routeKnn.ROUTE_SOURCE) continue;
        rows.push({ id, distance: l2Distance(query, vector) });
      }
      rows.sort((a, b) => (a.distance - b.distance) || (a.id < b.id ? -1 : 1));
      return rows.slice(0, limit);
    },
  };
}

// --- the seeded world --------------------------------------------------------------------------

const WORLD = { vectors: new Map(), rows: [] };

function buildWorld() {
  const next = lcg(20261116);
  const add = (index, label, axis, v1) => {
    const id = `rx-${label}-${String(index).padStart(3, '0')}`;
    WORLD.vectors.set(id, clusterVector(axis, 0.02, next));
    WORLD.rows.push({
      id,
      label,
      session_ref: `ctm:sess-${label}-${index}`,
      v1,
      timestamp: new Date(NOW_MS - (index + 1) * 60_000).toISOString(),
    });
  };
  for (let index = 0; index < EXAMPLE_COUNT; index += 1) add(index, 'owner_prose', OWNER_AXIS, { family: 'prose', author: 'owner' });
  for (let index = 0; index < EXAMPLE_COUNT; index += 1) add(index, 'code', CODE_AXIS, { family: 'code', author: null });
  return WORLD;
}

function insertWorld(db) {
  const statement = db.prepare(`
    INSERT INTO memories (id, source, source_id, memory_type, direction, content, metadata, timestamp)
    VALUES (?, ?, ?, ?, 'outbound', ?, ?, ?)
  `);
  // ONE transaction for the whole seed: 80 separate commits would each fsync (measured ~1 s per
  // test on this box), which is a harness cost, not fixture semantics.
  db.transaction(() => {
    for (const row of WORLD.rows) {
      statement.run(
        row.id, routeKnn.ROUTE_SOURCE, `src-${row.id}`, routeKnn.ROUTE_EXAMPLE_TYPE,
        `fixture prompt for ${row.label}`, JSON.stringify({
          label: row.label, label_rules: 1, session_ref: row.session_ref, v1: row.v1, lang: 'other',
        }), row.timestamp,
      );
    }
  })();
}

let dir = null;
let db = null;

// The fixture store is the TWO tables the router reads (`memories`, `kv_store`), created directly on
// a temp file so the test needs no brain.js, no migration ladder and no live data dir. `loadExamplesByIds`
// and the kv reader are the only reads the router makes, and both are plain SQL.
before(() => {
  buildWorld();
  dir = fs.mkdtempSync(path.join(TMP_ROOT, 'store-'));
  db = new Database(path.join(dir, 'router-fixture.db'));
  db.exec(`
    CREATE TABLE memories (
      id TEXT PRIMARY KEY, source TEXT, source_id TEXT, memory_type TEXT, direction TEXT,
      content TEXT, metadata TEXT, timestamp TEXT, archived_at TEXT
    );
    CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT);
  `);
});
beforeEach(() => {
  db.exec('DELETE FROM memories; DELETE FROM kv_store;');
  insertWorld(db);
  queryEmbedCache._clearForTests();
});
after(() => {
  try { db.close(); } catch { /* expected: an already-closed handle has nothing to release */ }
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  dir = null;
});

// The kv seam: read straight out of the temp brain's own kv_store, so the router reads exactly the
// row the calibration would have written.
function getKv(key) {
  const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(key);
  return row ? row.value : null;
}

function setThresholds(thresholds) {
  db.prepare("INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(THRESHOLDS_KV_KEY, JSON.stringify(thresholds));
}

const route = (text, extra = {}) => taskRouter.routeTask({ brainDb: db, text, getKv, ...extra });

// ── No thresholds ⇒ v1 ────────────────────────────────────────────────────────────────────

describe('with no thresholds every decision is v1', () => {
  it('maps the caller-supplied v1 verdict and nothing else', async () => {
    const embeddings = makeFakeEmbeddings(WORLD.vectors, { queryVector: WORLD.vectors.get('rx-owner_prose-000') });
    const decision = await route(DOC_LINK_EMAIL_PROMPT, { embeddings, v1: { family: 'code' } });
    assert.equal(decision.source, 'v1');
    assert.equal(decision.probability, null);
    assert.equal(decision.router_version, 'route/v1');
    assert.deepEqual(decision.neighbours, []);

    assert.equal((await route('x', { embeddings, v1: { family: 'prose', author: 'owner' } })).label, 'owner_prose');
    assert.equal((await route('x', { embeddings, v1: { family: 'code' } })).label, 'code');
    assert.equal((await route('x', { embeddings, v1: { family: 'research' } })).label, 'research');
    assert.equal((await route('x', { embeddings, v1: { family: 'ops' } })).label, null);
    assert.equal((await route('x', { embeddings, v1: null })).label, null);
    // v1 is an INPUT: the router never calls the classifier itself.
    assert.equal((await route('x', { embeddings })).source, 'v1');
  });

  it('an empty thresholds row is the same as none', async () => {
    setThresholds({});
    const embeddings = makeFakeEmbeddings(WORLD.vectors, { queryVector: WORLD.vectors.get('rx-owner_prose-000') });
    const decision = await route(DOC_LINK_EMAIL_PROMPT, { embeddings, v1: { family: 'code' } });
    assert.equal(decision.source, 'v1');
  });

  it('the flag off keeps every decision on the v1 mapping', async () => {
    setThresholds(THRESHOLDS);
    const embeddings = makeFakeEmbeddings(WORLD.vectors, { queryVector: WORLD.vectors.get('rx-owner_prose-000') });
    process.env.MEMDA_TASK_ROUTER = '0';
    try {
      const decision = await route(DOC_LINK_EMAIL_PROMPT, { embeddings, v1: { family: 'code' } });
      assert.equal(decision.source, 'v1');
      assert.equal(decision.label, 'code');
    } finally {
      delete process.env.MEMDA_TASK_ROUTER;
    }
  });
});

// ── kNN ───────────────────────────────────────────────────────────────────────────────────

describe('a doc-link email routes owner_prose by kNN', () => {
  it('votes with the fixture neighbours while v1 reads prose/repo', async () => {
    setThresholds(THRESHOLDS);
    const embeddings = makeFakeEmbeddings(WORLD.vectors, { queryVector: clusterVector(OWNER_AXIS, 0.01, lcg(7)) });
    const v1 = classifyJobKind(DOC_LINK_EMAIL_PROMPT);
    assert.equal(v1.family, 'prose', 'v1 reads this as repo prose — the failure the calibration fixes');
    assert.equal(v1.author, 'repo');

    const decision = await route(DOC_LINK_EMAIL_PROMPT, { embeddings, v1 });
    assert.equal(decision.source, 'knn');
    assert.equal(decision.label, 'owner_prose');
    assert.ok(decision.probability >= THRESHOLDS.owner_prose, `share ${decision.probability} clears the threshold`);
    assert.equal(decision.neighbours.length, 5, 'the top 5 neighbours ride along for inspection');
    assert.ok(decision.neighbours.every((neighbour) => neighbour.label === 'owner_prose'));
    assert.ok(decision.neighbours.every((neighbour) => typeof neighbour.memory_id === 'string' && neighbour.similarity > 0));
    assert.deepEqual(decision.neighbours.map((n) => n.similarity), [...decision.neighbours].map((n) => n.similarity).sort((a, b) => b - a),
      'most similar first');
  });

  it('the code cluster wins for a code query', async () => {
    setThresholds(THRESHOLDS);
    const embeddings = makeFakeEmbeddings(WORLD.vectors, { queryVector: clusterVector(CODE_AXIS, 0.01, lcg(11)) });
    const decision = await route('refactor the parser loop', { embeddings, v1: { family: 'code' } });
    assert.equal(decision.source, 'knn');
    assert.equal(decision.label, 'code');
  });

  it('the recall renders the owner-prose recipe even though v1 said prose/repo', async () => {
    setThresholds(THRESHOLDS);
    const embeddings = makeFakeEmbeddings(WORLD.vectors, { queryVector: clusterVector(OWNER_AXIS, 0.01, lcg(7)) });
    const v1 = classifyJobKind(DOC_LINK_EMAIL_PROMPT);
    const agentMemoryTools = require('../lib/agent-memory-tools');
    const NOTE = { id: 'note-a', summary: 'the commit gate lives in tools/test-gate.sh', kind: 'procedure', revision: 3, scope: { kind: 'repository', id: '/repo/w' }, sources: ['memory:a'] };
    // Recording doubles for the two collaborators the recall recipe uses. They are doubles (not the
    // real modules) so this file needs no brain.js — the assertion is that the RECIPE ran, which is
    // the call itself.
    const packCalls = [];
    const writingPack = {
      buildVoicePack: (opts) => { packCalls.push(['build', opts]); return { exemplars: [{ id: 'ex-1' }] }; },
      renderVoiceRecallBlock: (pack, opts) => { packCalls.push(['render', opts]); return '## Owner voice\nfixture pack'; },
      recordCorrectionCandidate: () => null,
    };
    const briefing = {
      format: ({ notes, budget }) => ({
        text: notes.map((note) => note.summary).join('\n').slice(0, budget),
        included_ids: notes.map((note) => note.id),
        omitted_count: 0,
      }),
    };
    // The injected seam lib/agent-memory-tools.js#_routeForTurn expects: production wiring lives in
    // packages/agent/mcp-server/init/01.js and binds the brain + embeddings; this test binds the fixtures.
    const deps = {
      ctmContextClient: {
        agentMemoryScope: async (session) => ({
          ok: true, session_id: session, provider_session_id: `${session}-prov`, repository_id: '/repo/w',
          process_generation: 7, client: 'claude',
        }),
      },
      recall: { recallAgentMemory: async () => ({ status: 'ok', notes: [NOTE] }) },
      briefing,
      writingPack,
      routeTask: (args) => route(args.text, { embeddings, v1: args.v1, priorRoute: args.priorRoute }),
      routeRecipe: (label) => taskRouter.recipeFor(label),
    };
    const args = {
      query: DOC_LINK_EMAIL_PROMPT,
      parent_agent_session_id: 'sess-w',
      job_kind: v1,
      budgets: brokerModule.RECIPE_REQUEST_BUDGETS,
    };
    const result = await agentMemoryTools.executeRecall(deps, args, {});
    assert.equal(result.status, 'ok');
    assert.equal(result.route.label, 'owner_prose');
    assert.equal(result.route.source, 'knn');
    assert.equal(result.route.router_version, 'route/v1');
    assert.deepEqual(packCalls.map(([what]) => what), ['build', 'render'], 'the owner-voice pack was rendered');
    assert.deepEqual(result.voice_exemplar_ids, ['ex-1']);
    assert.ok(result.prompt_context.includes('fixture pack'), 'the voice block is in the recall context');
    assert.equal(result.budget_used, brokerModule.RECIPE_REQUEST_BUDGETS.owner_prose, 'the owner-prose recipe budget');

    // The contrast: a turn the router did NOT decide keeps today's shape — no route, no budget_used,
    // and (with v1 reading the doc link as prose/repo) no owner-voice recipe.
    packCalls.length = 0;
    const plain = await agentMemoryTools.executeRecall(
      { ...deps, routeTask: async () => null },
      { query: DOC_LINK_EMAIL_PROMPT, parent_agent_session_id: 'sess-w', job_kind: v1 },
      {},
    );
    assert.equal(Object.prototype.hasOwnProperty.call(plain, 'route'), false, 'no learned route ⇒ no route field');
    assert.equal(Object.prototype.hasOwnProperty.call(plain, 'budget_used'), false);
    assert.deepEqual(packCalls, [], 'v1 prose/repo is NOT the owner recipe');
    assert.equal(plain.status, 'ok');
  });
});

// ── Sticky ────────────────────────────────────────────────────────────────────────────────

describe('sticky session route', () => {
  it('a short follow-up inherits an owner_prose prior route', async () => {
    setThresholds(THRESHOLDS);
    const embeddings = { getModelConfig: () => null }; // no embedder ⇒ kNN abstains; sticky is what is left
    const decision = await route(FOLLOW_UP, { embeddings, priorRoute: { label: 'owner_prose', source: 'knn' }, v1: { family: 'ops' } });
    assert.equal(decision.source, 'sticky');
    assert.equal(decision.label, 'owner_prose');
    assert.equal(decision.probability, null);
    assert.deepEqual(decision.neighbours, []);
  });

  it('never inherits `none`, and never a long or priorless prompt', async () => {
    setThresholds(THRESHOLDS);
    const embeddings = { getModelConfig: () => null };
    assert.equal((await route(FOLLOW_UP, { embeddings, priorRoute: { label: 'none' }, v1: { family: 'code' } })).source, 'v1');
    assert.equal((await route(`${'x'.repeat(200)} improve it`, { embeddings, priorRoute: { label: 'owner_prose' }, v1: { family: 'code' } })).source, 'v1');
    assert.equal((await route(FOLLOW_UP, { embeddings, v1: { family: 'code' } })).source, 'v1');
  });

  it('a kNN decision beats sticky', async () => {
    setThresholds(THRESHOLDS);
    const embeddings = makeFakeEmbeddings(WORLD.vectors, { queryVector: clusterVector(CODE_AXIS, 0.01, lcg(11)) });
    const decision = await route(DOC_LINK_EMAIL_PROMPT, {
      embeddings, priorRoute: { label: 'owner_prose', source: 'knn' }, v1: { family: 'ops' },
    });
    assert.equal(decision.source, 'knn');
    assert.equal(decision.label, 'code');
  });
});

// ── The budget ────────────────────────────────────────────────────────────────────────────

describe('an embedding slower than the budget abstains (the deadline, not a delay)', () => {
  // The budget is proved with a FAKE clock, not a wall-clock assertion: the router's own timeout is
  // the only timer involved, so ticking exactly `budgetMs` is the causal barrier at which the
  // decision must already exist. A real elapsed-time bound would be a flake, not evidence.
  it('a never-resolving embedder yields the v1 mapping once the budget elapses', async (t) => {
    setThresholds(THRESHOLDS);
    const embeddings = makeFakeEmbeddings(WORLD.vectors, { embedNever: true });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = route(DOC_LINK_EMAIL_PROMPT, { embeddings, v1: { family: 'code' }, budgetMs: 60 });
    t.mock.timers.tick(60);
    const decision = await pending;
    assert.equal(decision.source, 'v1', 'no vector arrived, so no kNN');
    assert.equal(decision.label, 'code');
  });

  it('a slow-but-finite embedder still lands inside the budget', async (t) => {
    setThresholds(THRESHOLDS);
    const embeddings = makeFakeEmbeddings(WORLD.vectors, { embedDelayMs: 10_000 });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = route(DOC_LINK_EMAIL_PROMPT, { embeddings, v1: { family: 'code' }, budgetMs: 50 });
    t.mock.timers.tick(50);
    const decision = await pending;
    assert.equal(decision.source, 'v1');
  });

  it('a cached vector is used without waiting on the embedder at all', async () => {
    setThresholds(THRESHOLDS);
    const queryVector = clusterVector(OWNER_AXIS, 0.01, lcg(7));
    const embeddings = makeFakeEmbeddings(WORLD.vectors, { embedNever: true });
    queryEmbedCache.setCachedQueryEmbedding(DOC_LINK_EMAIL_PROMPT, queryVector);
    const decision = await route(DOC_LINK_EMAIL_PROMPT, { embeddings, v1: { family: 'code' }, budgetMs: 20 });
    assert.equal(decision.source, 'knn');
    assert.equal(decision.label, 'owner_prose');
    // There is no synchronous twin exported any more — the cache-hit path above IS `routeTask`, and
    // the learned route reaches turns through the recall/hook path (`executeRecall`), not a preflight
    // that can only ever read a cache it does not fill.
    assert.deepEqual(Object.keys(taskRouter).filter((key) => /Sync$/.test(key)), [], 'no synchronous twin is exported');
  });
});

// ── The postflight warning ────────────────────────────────────────────────────────────────

describe('the owner-prose postflight asks for memda_writing_check', () => {
  const evidence = require('../mcp-server/parts/04-evidence-from');
  const OWNER_ROUTE = {
    route: 'draft_as_owner', route_label: 'owner_prose', should_use_memda: true, matched: [{ name: 'owner_prose', hits: ['knn'] }],
  };
  const preflight = { route: OWNER_ROUTE, must_use_memda_before_answer: true, context_was_injected: true };

  it('warns when no tool name ends with memda_writing_check', () => {
    const check = evidence.buildPostflightCheck({
      query: 'draft the launch note', used_tools: ['Bash', 'mcp__memda__memda_writing_pack'], preflight,
    });
    assert.equal(check.status, 'warning');
    assert.ok(check.warnings.some((warning) => /memda_writing_check/.test(warning)), check.warnings.join(' | '));
  });

  it('is silent once the check ran, and never invents a warning without used_tools', () => {
    const ok = evidence.buildPostflightCheck({
      query: 'draft the launch note', used_tools: ['mcp__memda__memda_writing_check'], preflight,
    });
    assert.equal(ok.status, 'pass');
    assert.ok(!ok.warnings.some((warning) => /memda_writing_check/.test(warning)));

    const unknown = evidence.buildPostflightCheck({ query: 'draft the launch note', preflight });
    assert.ok(!unknown.warnings.some((warning) => /memda_writing_check/.test(warning)), 'no used_tools means "unknown", not "none ran"');
  });
});

// ── The broker's ledger row ───────────────────────────────────────────────────────────────

describe('the broker records the route/v1 decision', () => {
  async function prepare(payload) {
    const rows = [];
    const broker = brokerModule.createAgentMemoryBroker({
      recall: () => Promise.resolve(payload),
      resolveSession: () => Promise.resolve({
        session_id: 'sess-1', provider_session_id: 'prov-1', process_generation: 3, client: 'claude', repository_id: null,
      }),
      turnRoutes: { recordRouteDecision: (row) => { rows.push(row); return Promise.resolve({ ok: true }); } },
      sessionRole: () => 'owner',
    });
    const result = await broker.prepare({
      ctm_session_id: 'sess-1', provider_session_id: 'prov-1', process_generation: 3, client: 'claude',
      prompt: 'draft the launch note for the team', prompt_id: 'turn-1',
    });
    await new Promise((resolve) => setImmediate(resolve)); // the ledger write is fire-and-forget
    return { result, rows };
  }

  it('records label/source/probability and routerVersion route/v1 from the response', async () => {
    const { result, rows } = await prepare({
      status: 'ok', prompt_context: 'ctx', included_ids: ['m1'],
      route: { label: 'owner_prose', source: 'knn', probability: 0.82, router_version: 'route/v1' },
    });
    assert.equal(result.status, 'ok');
    assert.deepEqual(Object.keys(result).sort(), ['context', 'included_ids', 'receipt_id', 'status'],
      'the caller-facing envelope is unchanged — the route does not leak');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].decision.routerVersion, 'route/v1');
    assert.equal(rows[0].decision.label, 'owner_prose');
    assert.equal(rows[0].decision.source, 'knn');
    assert.equal(rows[0].decision.probability, 0.82);
    assert.equal(rows[0].sessionRole, 'owner');
    assert.ok(rows[0].v1.family, 'v1 is still recorded beside the route');
  });

  it('an older Memda response (no route) is recorded exactly as before', async () => {
    const { rows } = await prepare({ status: 'ok', prompt_context: 'ctx', included_ids: ['m1'] });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].decision.routerVersion, 'job-kind/v1');
    assert.equal(rows[0].decision.source, 'v1');
    assert.equal(rows[0].decision.label, null);
    assert.equal(rows[0].decision.probability, null);
  });

  it('a malformed route is ignored — the row is the plain v1 one', async () => {
    const { rows } = await prepare({
      status: 'ok', prompt_context: 'ctx', included_ids: ['m1'], route: { label: 'owner_prose' },
    });
    assert.equal(rows[0].decision.routerVersion, 'job-kind/v1');
    assert.equal(rows[0].decision.source, 'v1');
  });
});

// ── The silent catches leave ONE bounded line ───────────────────────────────────
//
// Every `catch` in this path degrades the turn to a smaller answer (v1 instead of kNN, the caller's
// own budget instead of the recipe's), which is exactly what a wrong-path/wrong-arg bug looks like
// from the outside. Each site now reports once per PROCESS per reason, with the error CLASS only —
// and an expected absence (a reader that returns nothing, a missing kv row) stays quiet, because it
// never reaches a `catch` at all.
describe('a throwing reader logs one bounded line; an absent row stays quiet', () => {
  // Capture console.error for the duration of one case and restore it whatever happens.
  async function withCapturedErrors(fn) {
    const lines = [];
    const real = console.error;
    console.error = (...args) => { lines.push(args.map(String).join(' ')); };
    try {
      await fn(lines);
    } finally {
      console.error = real;
    }
    return lines;
  }

  it('the thresholds read: one line per reason per process, class only, quiet when the row is absent', async () => {
    const lines = await withCapturedErrors(async (captured) => {
      const throwing = () => {
        throw Object.assign(new Error('no such table: kv_store'), { code: 'SQLITE_ERROR' });
      };
      const first = await taskRouter.routeTask({ brainDb: db, text: 'x', getKv: throwing, v1: { family: 'code' } });
      const second = await taskRouter.routeTask({ brainDb: db, text: 'x', getKv: throwing, v1: { family: 'code' } });
      assert.equal(first.source, 'v1', 'a broken reader abstains, it does not throw');
      assert.equal(second.source, 'v1');
      const read = captured.filter((line) => line.includes('reason=thresholds_read_failed'));
      assert.equal(read.length, 1, `one line per process per reason (got ${JSON.stringify(captured)})`);
      assert.match(read[0], /^\[task-router\] /);
      assert.match(read[0], /class=SQLITE_ERROR/, 'the error class is reported');
      assert.ok(!read[0].includes('no such table'), 'the error MESSAGE never rides the line');

      // A DIFFERENT reason is a different line (the parse path, which a wrong json shape reaches).
      const parsed = await taskRouter.routeTask({ brainDb: db, text: 'x', getKv: () => 'not json', v1: { family: 'code' } });
      assert.equal(parsed.source, 'v1');
      assert.equal(captured.filter((line) => line.includes('reason=thresholds_parse_failed')).length, 1);

      // Expected absence: a reader with no row (undefined/null/'{}') throws nothing and logs nothing.
      const before = captured.length;
      await taskRouter.routeTask({ brainDb: db, text: 'x', getKv: () => undefined, v1: { family: 'code' } });
      await taskRouter.routeTask({ brainDb: db, text: 'x', getKv: () => null, v1: { family: 'code' } });
      assert.equal(captured.length, before, 'an absent thresholds row is not a failure and is not logged');
    });
    assert.ok(lines.length >= 2);
  });

  it('_routeBudget: a throwing routeRecipe logs once, keeps the caller budget, and the recall still answers', async () => {
    setThresholds(THRESHOLDS);
    const embeddings = makeFakeEmbeddings(WORLD.vectors, { queryVector: clusterVector(OWNER_AXIS, 0.01, lcg(7)) });
    const agentMemoryTools = require('../lib/agent-memory-tools');
    const v1 = classifyJobKind(DOC_LINK_EMAIL_PROMPT);
    const NOTE = { id: 'note-a', summary: 'x', kind: 'procedure', revision: 1, scope: { kind: 'repository', id: '/repo/w' }, sources: ['memory:a'] };
    const deps = {
      ctmContextClient: {
        agentMemoryScope: async (session) => ({
          ok: true, session_id: session, provider_session_id: `${session}-prov`, repository_id: '/repo/w',
          process_generation: 7, client: 'claude',
        }),
      },
      recall: { recallAgentMemory: async () => ({ status: 'ok', notes: [NOTE] }) },
      briefing: { format: ({ notes, budget }) => ({ text: 'b', included_ids: notes.map((n) => n.id), omitted_count: 0, budget }) },
      writingPack: { buildVoicePack: () => ({ exemplars: [] }), renderVoiceRecallBlock: () => '', recordCorrectionCandidate: () => null },
      routeTask: (args) => route(args.text, { embeddings, v1: args.v1, priorRoute: args.priorRoute }),
      routeRecipe: () => { throw Object.assign(new Error('table missing'), { code: 'SQLITE_ERROR' }); },
    };
    const args = { query: DOC_LINK_EMAIL_PROMPT, parent_agent_session_id: 'sess-f4', job_kind: v1, budgets: brokerModule.RECIPE_REQUEST_BUDGETS };
    const lines = [];
    const real = console.error;
    console.error = (...parts) => { lines.push(parts.map(String).join(' ')); };
    let result;
    try {
      result = await agentMemoryTools.executeRecall(deps, args, {});
      await agentMemoryTools.executeRecall(deps, { ...args, query: `${DOC_LINK_EMAIL_PROMPT} again` }, {});
    } finally {
      console.error = real;
    }
    assert.equal(result.status, 'ok', 'a broken recipe table never fails the turn');
    const budgetLines = lines.filter((line) => line.includes('reason=route_recipe_failed'));
    assert.equal(budgetLines.length, 1, `one line per process per reason (got ${JSON.stringify(lines)})`);
    assert.match(budgetLines[0], /^\[agent-memory\] /);
    assert.match(budgetLines[0], /class=SQLITE_ERROR/);
  });

  it('the route-knn reads: each broken handle reports its own reason once, an empty store stays quiet', async () => {
    const brokenHandle = () => new Proxy({}, {
      get() {
        return () => { throw Object.assign(new Error('no such table: memories'), { code: 'SQLITE_ERROR' }); };
      },
    });
    await withCapturedErrors(async (lines) => {
      assert.deepEqual(routeKnn.loadRouteExamples(brokenHandle()), [], 'a throwing enumeration is "no examples", not a crash');
      assert.deepEqual(routeKnn.loadExamplesByIds(brokenHandle(), ['m1']), []);
      routeKnn.loadRouteExamples(brokenHandle());
      routeKnn.loadExamplesByIds(brokenHandle(), ['m1']);
      const select = lines.filter((line) => line.includes('reason=route_examples_select_failed'));
      const byIds = lines.filter((line) => line.includes('reason=examples_by_ids_failed'));
      assert.equal(select.length, 1, `one line per process for the corpus SELECT (got ${JSON.stringify(lines)})`);
      assert.equal(byIds.length, 1, `one line per process for the candidate SELECT (got ${JSON.stringify(lines)})`);
      assert.match(select[0], /^\[route-knn\] /);
      assert.match(select[0], /class=SQLITE_ERROR/);
      assert.ok(!select[0].includes('no such table'), 'the error MESSAGE never rides the line');

      // The vector read: a reader that throws falls back to the search's own distance, and is logged.
      // The handle answers the candidate SELECT with one labelled example, so the neighbour survives.
      const oneRow = { prepare: () => ({ all: () => [{ id: 'm1', timestamp: new Date(NOW_MS).toISOString(), metadata: JSON.stringify({ label: 'owner_prose' }) }] }) };
      const embeddings = { searchSimilarMemories: () => [{ id: 'm1', distance: 0.5 }] };
      const throwingReader = () => { throw Object.assign(new Error('no vec table'), { code: 'SQLITE_ERROR' }); };
      const fallback = routeKnn.nearestRouteExamples({
        embeddings, brainDb: oneRow, vector: WORLD.vectors.get('rx-owner_prose-000'), k: 5, nowMs: NOW_MS,
        readVector: throwingReader,
      });
      routeKnn.nearestRouteExamples({
        embeddings, brainDb: oneRow, vector: WORLD.vectors.get('rx-owner_prose-000'), k: 5, nowMs: NOW_MS,
        readVector: throwingReader,
      });
      assert.equal(fallback.length, 1, 'the neighbour is still reported, on the search distance');
      assert.equal(fallback[0].memory_id, 'm1');
      const vectorLines = lines.filter((line) => line.includes('reason=stored_vector_read_failed'));
      assert.equal(vectorLines.length, 1, `one line per process for the vector read (got ${JSON.stringify(lines)})`);

      // Expected absence: a brain with no rows at all returns [] and logs nothing.
      lines.length = 0;
      assert.deepEqual(routeKnn.loadRouteExamples({ prepare: () => ({ all: () => [] }) }), []);
      assert.deepEqual(routeKnn.loadExamplesByIds({ prepare: () => ({ all: () => [] }) }, ['m1']), []);
      assert.deepEqual(lines, [], 'an empty corpus is not a failure');
    });
  });
});
