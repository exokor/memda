'use strict';
// think.runOnce(), tasks.runDueTasks() and
// reflect.runOnce() must route every brain write through
// packages/agent/loops/brain-write.js's brainWrite() — direct
// when this process holds the brain read-write, via the brain owner
// (parent-brain-owner-client.brainCall) when it is read-only. This file
// drives each loop's real write path twice: once simulating a read-only
// process (stubbed .readonly + a recording owner stub), once on the
// real read-write test brain, asserting the owner stub is only ever
// exercised in the first case.
//
// "Simulated read-only": brainWrite computes canWrite() from
// `brain.isDbOpen() && !brain.getDb().readonly` (no
// brain.js edits), so simulating read-only wraps brain.getDb() in a Proxy
// that reports `.readonly === true` while the underlying sqlite handle
// stays the same read-write test fixture — same as production's
// brain-owner-worker `_brainCall`, which executes the SAME brain.<method>()
// (or the same custom batch function) the direct path would have, just
// from a different process. The recording owner stub below does exactly
// that, so behavior (rows written, values returned) matches the RW path —
// only the transport differs.

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

const brain = require('../brain');
const parentBrainOwner = require('../lib/parent-brain-owner-client');
const { commitThinkExtraction } = require('../loops/brain-custom-writes');
// Prompt/skill jobs run only on the derivation home; inject it (no CTM here).
const HOME_PLACEMENT = Object.freeze({ home: true, role: 'none', reason: 'not_box' });

// The base whitelisted methods, plus
// commitThinkExtraction (think's atomic multi-write batch). A follow-up fix removed
// appendTaskEvent from the owner-call whitelist with its accessor and the
// `task_events` table (brain migration 99), so it is gone from this mirror too.
//
// The task-ledger and briefing-item ops (insertTask,
// updateTask, insertTaskRun, updateTaskRun, insertTaskNotification,
// insertBriefingItem, updateBriefingItem) are gone from the owner-call
// whitelist with their tables (migration 97), so they are gone from this
// mirror too — a call to one of them must fail the assertion below, not pass it.
const WHITELISTED_METHODS = new Set([
  'insertKnowledge', 'insertQuestion', 'updateMemoryClassification', 'updateMemoryExtraction', 'upsertCheckpoint',
  'setKv',
  'insertChatMessage',
  'insertDailySummary', 'updateKnowledgeStatus', 'answerQuestion',
  'commitThinkExtraction', 'markMemoriesExtractionSkipped',
  // Reflect's decay pass and think's entity-graph
  // enrichment now route through brainWrite too.
  'decayImportance',
  // Think plans entity links in the job and sends ONE commitEntityLinks per tick.
  'commitEntityLinks',
  // Embeddings.init()'s provider auto-selection creates the per-model vec
  // table through the same owner-side custom write createEmbeddingTables already uses.
  'ensureEmbeddingSchema',
  // The jobs writes the `jobs` scheduler job makes from
  // inside the read-only worker (jobs/job-runner.js), mirroring
  // brain/owner-call-whitelist.js's jobs entries.
  'startRun', 'finishRun', 'markLostRuns', 'pruneRuns', 'updateJob',
  // ...and the Inbox item a successful `delivery='inbox'` run delivers
  // (brain/inbox-store.js).
  'addInboxItem',
  // The running-fact row writes — the insert with its validity
  // window and the lifecycle metadata/status patch, reached by brain/running-facts.js through
  // brainWrite. The scheduler worker running conversation-subscriber is read-only by role, and the
  // standalone MCP server (`memda_fact set/resolve`) opens the brain read-only too.
  'commitRunningFactRow',
]);

// The "simulated read-only" fixture used to be a Proxy that
// only reported `.readonly === true` while the UNDERLYING connection stayed
// genuinely read-write — so a write that bypassed brainWrite entirely (the
// bugs) still silently succeeded and this suite could not tell the difference. Now the
// real, single, shared better-sqlite3 handle gets `PRAGMA query_only = 1` for real, so
// any write attempted OUTSIDE the owner-simulated window below genuinely throws
// SQLITE_READONLY — proving the claim that every write is delivered as
// brainCall with no SQLITE_READONLY, not just that "the routed sites route".
// `PRAGMA query_only = 1` alone did NOT block `CREATE VIRTUAL TABLE ... USING
// vec0` (embeddings' direct DDL went through under the fixture and this
// suite stayed green while a live instance was failing with SQLITE_READONLY). A real read-only
// better-sqlite3 connection rejects every write statement, DDL included — so the fixture
// now also rejects any write-verb SQL handed to prepare()/exec() while the simulated
// read-only window is active (lifted only inside the owner-stub window below), with the
// same "attempt to write a readonly database" message the real driver produces.
const SQL_WRITE_VERB_RE = /^\s*(?:CREATE|DROP|ALTER|INSERT|UPDATE|DELETE|REPLACE|REINDEX|VACUUM|BEGIN|COMMIT|WITH)\b/i;
let _simulatedReadonlyBlocksWrites = false;
function _readonlyError() {
  const err = new Error('attempt to write a readonly database');
  err.code = 'SQLITE_READONLY';
  return err;
}
function stubReadonly() {
  const originalGetDb = brain.getDb;
  const real = originalGetDb.call(brain);
  real.pragma('query_only = 1');
  _simulatedReadonlyBlocksWrites = true;
  brain.getDb = (...args) => {
    const target = originalGetDb.apply(brain, args);
    return new Proxy(target, {
      get(t, prop, receiver) {
        if (prop === 'readonly') return true;
        if (prop === 'prepare' || prop === 'exec') {
          return (sql, ...rest) => {
            if (_simulatedReadonlyBlocksWrites && SQL_WRITE_VERB_RE.test(String(sql))) throw _readonlyError();
            return t[prop](sql, ...rest);
          };
        }
        return Reflect.get(t, prop, t);
      },
    });
  };
  return {
    real,
    restore: () => {
      brain.getDb = originalGetDb;
      _simulatedReadonlyBlocksWrites = false;
      try { real.pragma('query_only = 0'); } catch { /* expected: test-fixture cleanup best effort */ }
    },
  };
}

// Simulate this process being read-only for the duration of `fn`: the shared
// connection is genuinely query_only=1 (see stubReadonly above), brain.getDb()
// reports .readonly === true, parentBrainOwner.isAvailable() -> true, and every
// brainCall(method, args) is recorded into `calls` and executed for real against
// the same fixture (mirroring brain-owner-worker's own `_brainCall`, including its
// CUSTOM_BRAIN_CALLS preference for commitThinkExtraction). The real brain owner
// runs in a DIFFERENT process with its own writable connection to the same file —
// simulated here (single test process, single shared connection) by lifting
// query_only for the exact duration of the routed call only, so a write that
// bypasses this stub entirely never gets that window and stays genuinely blocked.
// Restores everything afterward, even on throw.
async function withSimulatedReadonly(calls, fn) {
  const { real, restore } = stubReadonly();
  const originalIsAvailable = parentBrainOwner.isAvailable;
  const originalBrainCall = parentBrainOwner.brainCall;
  parentBrainOwner.isAvailable = () => true;
  parentBrainOwner.brainCall = async (method, args) => {
    calls.push({ method, args });
    assert.ok(WHITELISTED_METHODS.has(method), `"${method}" routed through brainCall but is not one of the whitelisted methods`);
    const argList = Array.isArray(args) ? args : [args];
    // A real owner RPC never completes synchronously — yield first so the caller's own
    // synchronous continuation (e.g. an un-awaited setKv followed by a direct DDL) runs
    // under the read-only fixture instead of inside this owner window.
    await new Promise((resolve) => setImmediate(resolve));
    real.pragma('query_only = 0');
    _simulatedReadonlyBlocksWrites = false;
    try {
      if (method === 'commitThinkExtraction') return commitThinkExtraction(argList[0]);
      if (method === 'markMemoriesExtractionSkipped') return require('../loops/brain-custom-writes').markMemoriesExtractionSkipped(argList[0]);
      if (method === 'commitEntityLinks') return require('../loops/brain-custom-writes').commitEntityLinks(argList[0]);
      // The running-fact row write — mirrors brain-owner-worker's CUSTOM_BRAIN_CALLS entry.
      if (method === 'commitRunningFactRow') return require('../loops/brain-custom-writes').commitRunningFactRow(argList[0]);
      // Mirrors brain-owner-worker's CUSTOM_BRAIN_CALLS entry for this method.
      if (method === 'ensureEmbeddingSchema') return require('../embeddings')._commitEnsureEmbeddingSchema(argList[0]);
      return await brain[method](...argList);
    } finally {
      real.pragma('query_only = 1');
      _simulatedReadonlyBlocksWrites = true;
    }
  };
  try {
    return await fn();
  } finally {
    restore();
    parentBrainOwner.isAvailable = originalIsAvailable;
    parentBrainOwner.brainCall = originalBrainCall;
  }
}

// The RW brain path must never touch the owner client.
async function withOwnerCallForbidden(fn) {
  const originalBrainCall = parentBrainOwner.brainCall;
  parentBrainOwner.brainCall = async (method) => {
    throw new Error(`owner client must not be called under an RW brain (method=${method})`);
  };
  try {
    return await fn();
  } finally {
    parentBrainOwner.brainCall = originalBrainCall;
  }
}

function freshBrain(prefix) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `memda-${prefix}-readonly-routing-`));
  brain.closeDb();
  brain.initDb(path.join(tmpDir, 'test.db'));
  brain.setOwner('name', 'ReadonlyRoutingTestOwner');
  return tmpDir;
}

describe('commitThinkExtraction atomicity', () => {
  let tmpDir;
  beforeEach(() => { tmpDir = freshBrain('commit-atomicity'); });
  afterEach(() => { brain.closeDb(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  // Classification failures are deliberately best-effort (caught per-row,
  // pinned by tests-integration/think.test.js's "counts and reports per-row
  // classification write failures without aborting the loop") — so the
  // atomicity probe below uses a genuinely-fatal step (mark-done) instead of
  // classification to demonstrate the actual all-or-nothing guarantee: if
  // ANY non-best-effort write in the batch throws, NOTHING commits.
  it('a throwing write anywhere in the batch rolls back the WHOLE batch — no orphaned knowledge row, memory stays pending', () => {
    const mem = brain.insertMemory({ source: 'memda-chat', memory_type: 'observation', content: 'atomicity probe', timestamp: new Date().toISOString() });
    const originalUpdateMemoryExtraction = brain.updateMemoryExtraction;
    brain.updateMemoryExtraction = () => { throw new Error('simulated fatal failure marking memory done'); };
    try {
      assert.throws(() => commitThinkExtraction({
        verdicts: [{ entry: { category: 'technical', subject: 'AtomicityOwner', predicate: 'prefers', object: 'atomicity', confidence: 0.9, source_memory_ids: [mem.id] }, verdict: { kind: 'ADD' } }],
        classifications: [],
        doneMemoryIds: [mem.id],
      }), /simulated fatal failure/);
    } finally {
      brain.updateMemoryExtraction = originalUpdateMemoryExtraction;
    }
    assert.equal(
      brain.findKnowledge({ subject: 'AtomicityOwner', predicate: 'prefers' }).length, 0,
      'insertKnowledge must have been rolled back along with the failed mark-done',
    );
    const stillPending = brain.listMemories({ extractionStatus: 'pending' });
    assert.ok(stillPending.some((m) => m.id === mem.id), 'memory must remain pending, never silently marked done without its knowledge');
  });

  it('the happy path commits knowledge, contradiction handling, and mark-done together', () => {
    const oldKnowledge = brain.insertKnowledge({ category: 'technical', subject: 'AtomicityOwner2', predicate: 'prefers', object: 'old-value', confidence: 0.5 });
    const mem = brain.insertMemory({ source: 'memda-chat', memory_type: 'observation', content: 'atomicity happy path', timestamp: new Date().toISOString() });
    const result = commitThinkExtraction({
      verdicts: [{
        entry: { category: 'technical', subject: 'AtomicityOwner2', predicate: 'prefers', object: 'new-value', confidence: 0.9, source_memory_ids: [mem.id] },
        verdict: {
          kind: 'SUPERSEDE',
          oldIds: [oldKnowledge.id],
          question: { question_type: 'contradiction', question: 'Which is current?', context: JSON.stringify({ old_id: oldKnowledge.id }) },
        },
      }],
      classifications: [],
      doneMemoryIds: [mem.id],
    });
    assert.equal(result.knowledgeExtracted, 1);
    const superseded = brain.findKnowledge({ subject: 'AtomicityOwner2', predicate: 'prefers', status: 'superseded' });
    assert.equal(superseded.length, 1, 'old knowledge should be superseded');
    const pendingQuestions = brain.listQuestions({ status: 'pending', question_type: 'contradiction' });
    assert.ok(pendingQuestions.some((q) => q.question === 'Which is current?'));
    const done = brain.listMemories({ extractionStatus: 'done' });
    assert.ok(done.some((m) => m.id === mem.id));
  });
});

describe('loop write routing under a read-only brain', () => {
  let previousNotifications;

  before(() => {
    previousNotifications = process.env.MEMDA_NOTIFICATIONS;
    process.env.MEMDA_NOTIFICATIONS = '0'; // never pop a real macOS notification from these tests
  });

  after(() => {
    if (previousNotifications === undefined) delete process.env.MEMDA_NOTIFICATIONS;
    else process.env.MEMDA_NOTIFICATIONS = previousNotifications;
  });

  describe('think.runOnce()', () => {
    let tmpDir;
    const mockExtract = async (memories, ownerName) => [{
      category: 'technical', subject: ownerName, predicate: 'prefers', object: 'early returns',
      confidence: 0.85, source_memory_ids: memories.map((m) => m.id),
    }];

    beforeEach(() => { tmpDir = freshBrain('think'); });
    afterEach(() => { brain.closeDb(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

    it('routes the whole extraction batch through brainCall(commitThinkExtraction), no SQLITE_READONLY', async () => {
      brain.insertMemory({ source: 'memda-chat', memory_type: 'observation', content: 'Early returns beat nested conditionals', timestamp: '2026-03-22T10:00:00Z' });
      const think = require('../loops/think');
      const calls = [];
      const result = await withSimulatedReadonly(calls, () => think.runOnce({ extractFn: mockExtract }));
      assert.equal(result.memoriesProcessed, 1);
      assert.equal(result.knowledgeExtracted, 1);
      assert.ok(calls.some((c) => c.method === 'commitThinkExtraction'));
      assert.ok(calls.some((c) => c.method === 'upsertCheckpoint'));
      assert.ok(calls.some((c) => c.method === 'commitEntityLinks'), 'entity-graph enrichment must route through brainCall too, no SQLITE_READONLY');
      assert.equal(calls.filter((c) => c.method === 'linkKnowledgeToEntities').length, 0, 'the per-fact owner op is gone');
      const done = brain.listMemories({ extractionStatus: 'done' });
      assert.equal(done.length, 1);
    });

    it('a verdict batch (supersede + question) also routes through commitThinkExtraction, no SQLITE_READONLY', async () => {
      // The confidence guard: a LOW-confidence entry whose conflict the model calls "supersedes"
      // is ADDed beside the confident row and carries a question. verdictFn is the real resolveVerdicts
      // with a stub LLM, so this is the real code path, not a hand-built verdict.
      const old = brain.insertKnowledge({ category: 'technical', subject: 'ContradictionOwner', predicate: 'prefers', object: 'old-editor', confidence: 0.9 });
      const mem = brain.insertMemory({ source: 'memda-chat', memory_type: 'observation', content: 'Now I prefer a different editor', timestamp: '2026-03-22T10:05:00Z' });
      const extractFn = async () => [{
        category: 'technical', subject: 'ContradictionOwner', predicate: 'prefers', object: 'new-editor',
        confidence: 0.2, // LOW confidence conflict -> the confidence guard attaches a question
        source_memory_ids: [mem.id],
      }];
      const verdictFn = (entries, deps) => require('../extraction/consolidation').resolveVerdicts(entries, {
        ...deps,
        completeForRole: async () => ({ content: JSON.stringify([{ entry_index: 0, candidate_id: old.id, verdict: 'supersedes', reason: 'stub' }]) }),
      });
      const think = require('../loops/think');
      const calls = [];
      const result = await withSimulatedReadonly(calls, () => think.runOnce({ extractFn, verdictFn }));
      assert.equal(result.knowledgeExtracted, 1);
      const commitCalls = calls.filter((c) => c.method === 'commitThinkExtraction');
      assert.equal(commitCalls.length, 1);
      assert.equal(commitCalls[0].args[0].verdicts.length, 1);
      assert.ok(commitCalls[0].args[0].verdicts[0].verdict.question, 'the guarded verdict should carry a question payload');
      assert.equal(brain.getKnowledge(old.id).status, 'active', 'the guard keeps the confident row active');
      const questions = brain.listQuestions({ status: 'pending', question_type: 'contradiction' });
      assert.ok(questions.some((q) => q.question.includes('old-editor') || q.question.includes('new-editor')));
    });

    it('a tick that inserts 5 facts issues exactly ONE commitEntityLinks and the links match the planner decisions', async () => {
      const { createEntityResolver, planEntityLinks } = require('../extraction/entity-link-planner');
      const think = require('../loops/think');
      const names = ['Alice Example', 'Bob Example', 'Alex Example', 'Dan Example', 'Erin Example'];
      const mem = brain.insertMemory({ source: 'memda-chat', memory_type: 'observation', content: 'Five colleagues: ' + names.join(', '), timestamp: '2026-03-22T10:00:00Z' });
      brain.insertEntity({ canonical_name: 'Alex Example', entity_type: 'person' }); // one pre-existing entity: the planner must REUSE it
      const extractFn = async () => names.map((name, i) => ({
        category: 'relationship', subject: name, predicate: 'works_with', object: ownerNameOf(i),
        confidence: 0.8, source_memory_ids: [mem.id],
      }));
      function ownerNameOf(i) { return i % 2 ? 'ReadonlyRoutingTestOwner' : 'SQLite'; }
      // What the planner decides for this exact batch, computed before the tick commits anything.
      const expected = planEntityLinks(
        names.map((name, i) => ({ id: `plan-${i}`, subject: name, object: ownerNameOf(i) })),
        'ReadonlyRoutingTestOwner',
        { resolver: createEntityResolver({ db: brain.getDb(), listPeople: brain.listPeople }) },
      );
      assert.ok(expected.filter((p) => p.subject).length >= 3, 'fixture sanity: the planner links several subjects, incl. the pre-existing entity');
      const calls = [];
      const result = await withSimulatedReadonly(calls, () => think.runOnce({ extractFn, verdictFn: async (entries) => entries.map((entry) => ({ entry, verdict: { kind: 'ADD' } })) }));
      assert.equal(result.added, 5);
      assert.equal(calls.filter((c) => c.method === 'commitEntityLinks').length, 1, 'exactly one entity-link owner op per tick');
      assert.equal(calls.filter((c) => c.method === 'linkKnowledgeToEntities').length, 0);
      const plansSent = calls.find((c) => c.method === 'commitEntityLinks').args[0];
      assert.equal(plansSent.length, expected.filter((p) => p.subject || p.object).length);
      for (let i = 0; i < names.length; i++) {
        const row = brain.findKnowledge({ subject: names[i], predicate: 'works_with' })[0];
        const decision = expected[i].subject;
        if (!decision) { assert.equal(row.subject_entity_id, null, `${names[i]}: planner decided no subject link`); continue; }
        assert.ok(row.subject_entity_id, `${names[i]} must be linked`);
        const entity = brain.getEntity ? brain.getEntity(row.subject_entity_id) : brain.getDb().prepare('SELECT * FROM entities WHERE id = ?').get(row.subject_entity_id);
        if (decision.entityId) assert.equal(row.subject_entity_id, decision.entityId, `${names[i]} reuses the planner's entity`);
        else assert.equal(entity.canonical_name, decision.create.canonical_name, `${names[i]} gets the entity the planner described`);
      }
    });

    it("think's model calls get a deadline of the request deadline minus 15 s", async () => {
      const think = require('../loops/think');
      brain.insertMemory({ source: 'memda-chat', memory_type: 'observation', content: 'Deadline probe memory', timestamp: '2026-03-22T10:00:00Z' });
      const requestDeadlineAt = Date.now() + 120000;
      const seen = {};
      const extractFn = async (memories, ownerName, callOpts) => {
        seen.extract = callOpts;
        return [{ category: 'technical', subject: ownerName, predicate: 'likes', object: 'deadlines', confidence: 0.9, source_memory_ids: memories.map((m) => m.id) }];
      };
      const verdictFn = async (entries, deps) => {
        seen.verdict = deps;
        return entries.map((entry) => ({ entry, verdict: { kind: 'ADD' } }));
      };
      await think.runOnce({ extractFn, verdictFn, requestDeadlineAt });
      for (const key of ['extract', 'verdict']) {
        assert.equal(seen[key].deadlineAt, requestDeadlineAt - 15000, `${key} call carries request deadline - 15 s`);
        assert.ok(seen[key].signal && seen[key].signal.aborted === false, `${key} call carries a live abort signal`);
      }
      // No injected budget and no worker context: nothing is imposed.
      brain.insertMemory({ source: 'memda-chat', memory_type: 'observation', content: 'Unbounded probe memory', timestamp: '2026-03-22T10:05:00Z' });
      seen.extract = null;
      await think.runOnce({ extractFn, verdictFn });
      assert.equal(seen.extract.signal, undefined);
      assert.equal(seen.extract.deadlineAt, undefined);
      // The worker publishes the request deadline in its execution context.
      brain.insertMemory({ source: 'memda-chat', memory_type: 'observation', content: 'Context probe memory', timestamp: '2026-03-22T10:10:00Z' });
      await require('../lib/runtime-execution-context').run({ deadlineAt: requestDeadlineAt }, () => think.runOnce({ extractFn, verdictFn }));
      assert.equal(seen.extract.deadlineAt, requestDeadlineAt - 15000);
    });

    it('under an RW brain, writes directly and never touches the owner client', async () => {
      brain.insertMemory({ source: 'memda-chat', memory_type: 'observation', content: 'Direct write path memory', timestamp: '2026-03-22T10:00:00Z' });
      const think = require('../loops/think');
      const result = await withOwnerCallForbidden(() => think.runOnce({ extractFn: mockExtract }));
      assert.equal(result.memoriesProcessed, 1);
      assert.equal(result.knowledgeExtracted, 1);
    });
  });

  // The tick that used to prove this was `tasks.runDueTasks`; the ONE
  // dispatcher is now jobs/job-runner.js's `runDueJobs`, which runs inside the
  // scheduler worker on a read-only brain handle and therefore has to route its
  // own writes through the same owner seam. The runner is called with NO `brain`
  // argument on purpose, so the real readBrain/brainWrite split is exercised.
  describe('jobs.runDueJobs()', () => {
    let tmpDir;
    const executors = { prompt: async () => ({ resultText: 'readonly-routing-ok' }) };
    const { runDueJobs } = require('../jobs/job-runner');

    beforeEach(() => { tmpDir = freshBrain('jobs'); });
    afterEach(() => { brain.closeDb(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

    // Seeded THROUGH the brain (the store is the only writer) and already past
    // its next occurrence, so the tick has exactly one candidate to run.
    function seedDueJob() {
      return brain.createJob({
        name: 'Readonly routing prompt job',
        action_kind: 'prompt',
        prompt: 'say something',
        trigger_kind: 'interval',
        trigger_spec: 'every 1h',
        delivery: 'inbox',
      }, { now: () => Date.now() - 2 * 60 * 60 * 1000 });
    }

    it('routes startRun/finishRun/addInboxItem/pruneRuns through brainCall, no SQLITE_READONLY', async () => {
      const job = seedDueJob();
      const calls = [];
      const result = await withSimulatedReadonly(calls, () => runDueJobs({ executors, placement: HOME_PLACEMENT }));
      assert.equal(result.ran, 1, 'the seeded job ran');
      const methodsSeen = new Set(calls.map((c) => c.method));
      assert.ok(methodsSeen.has('startRun'), 'the run row is opened through the owner');
      assert.ok(methodsSeen.has('finishRun'), 'and closed through the owner');
      assert.ok(methodsSeen.has('addInboxItem'), "the run's job_result item routes as well");
      assert.ok(methodsSeen.has('pruneRuns'), 'retention is a write, so it routes too');

      const [run] = brain.listJobRuns(job.id, { limit: 5 });
      assert.equal(run.status, 'succeeded');
      assert.ok(run.inbox_item_id, 'the delivered item really landed');
    });

    it('under an RW brain, writes directly and never touches the owner client', async () => {
      seedDueJob();
      const result = await withOwnerCallForbidden(() => runDueJobs({ executors, placement: HOME_PLACEMENT }));
      assert.equal(result.ran, 1);
    });
  });

  describe("reflect's run (runOnce)", () => {
    let tmpDir;

    beforeEach(() => { tmpDir = freshBrain('reflect'); });
    afterEach(() => { brain.closeDb(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

    it('routes insertDailySummary/upsertCheckpoint through brainCall, no SQLITE_READONLY', async () => {
      const reflect = require('../loops/reflect');
      const calls = [];
      const result = await withSimulatedReadonly(calls, () => reflect.runOnce({
        forceSummary: true,
        generateFn: async () => 'Deterministic test summary.',
      }));
      assert.equal(result.summaryGenerated, true);
      const methodsSeen = new Set(calls.map((c) => c.method));
      assert.ok(methodsSeen.has('insertDailySummary'));
      assert.ok(methodsSeen.has('upsertCheckpoint'));
      assert.ok(methodsSeen.has('decayImportance'), 'importance decay must route through brainCall too, no SQLITE_READONLY');
      const stored = brain.getDailySummary(new Date().toISOString().slice(0, 10));
      assert.ok(stored, 'daily summary row should exist');
    });

    it('under an RW brain, writes directly and never touches the owner client', async () => {
      const reflect = require('../loops/reflect');
      const result = await withOwnerCallForbidden(() => reflect.runOnce({
        forceSummary: true,
        generateFn: async () => 'Deterministic test summary.',
      }));
      assert.equal(result.summaryGenerated, true);
    });
  });

  // The running-fact store's row writes. Both
  // processes that run the store hold the brain READ-ONLY — the MCP server (the standalone
  // `memda_fact set/resolve` path) and the scheduler worker running conversation-subscriber (whose
  // promotion pass writes) — so an insert or a lifecycle patch must cross the owner seam, never touch
  // this process's own handle. A direct `brain().getDb()` write here would throw SQLITE_READONLY.
  describe('running-facts store', () => {
    const facts = require('../brain/running-facts');
    const PROBE_KIND = 'routing_probe';
    const NOW = Date.parse('2026-11-20T12:00:00.000Z');
    let tmpDir;

    const probe = (name) => ({ subject: { kind: PROBE_KIND, name }, aspect: 'mode', state: 'on', origin: 'reported', evidence: [{ kind: 'tool_result', ref: 't' }] });

    before(() => {
      facts.registerFactSubject({
        kind: PROBE_KIND,
        resolve: async (name) => (typeof name === 'string' && name.startsWith('rp-') ? { id: name, display: name } : null),
        names: async () => [],
        touch: async () => [],
        aspects: { mode: { states: ['on', 'off', 'unknown'], blockingStates: ['off'], delivery: 'focus' } },
      });
    });
    after(() => {
      facts._setFactStoreForTest(null);
      facts._resetFactRegistryForTest();
    });
    // The REAL store, not the unit double: this file's point is where the row write LANDS.
    beforeEach(() => { tmpDir = freshBrain('running-fact'); facts._setFactStoreForTest(null); });
    afterEach(() => { brain.closeDb(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

    it('setFact routes its row insert through brainCall(commitRunningFactRow), no SQLITE_READONLY', async () => {
      const calls = [];
      const written = await withSimulatedReadonly(calls, () => facts.setFact(
        { callerSessionId: 'sess-1', now: NOW },
        probe('rp-1'),
      ));
      assert.equal(written.ok, true, JSON.stringify(written));
      const insert = calls.find((c) => c.method === 'commitRunningFactRow');
      assert.ok(insert, `the row insert must route through the owner; saw ${calls.map((c) => c.method).join(',')}`);
      assert.equal(insert.args[0].op, 'insert');
      // …and the row is really there: the owner window ran the SAME custom write the RW path runs.
      assert.equal(facts.listFacts().some((f) => f.id === written.id && f.state === 'on'), true);
    });

    it('under an RW brain the store writes directly and never touches the owner client', async () => {
      const written = await withOwnerCallForbidden(() => facts.setFact(
        { callerSessionId: 'sess-1', now: NOW },
        probe('rp-2'),
      ));
      assert.equal(written.ok, true, JSON.stringify(written));
      assert.equal(facts.listFacts().some((f) => f.id === written.id), true);
    });
  });

  // Once init() was actually awaited, the
  // deferred:embeddings-init boot job surfaced "attempt to write a readonly database" —
  // _ensureVecTableForModel() ran CREATE VIRTUAL TABLE directly on the worker's
  // read-only handle from autoSelectProvider(). It must route through the same
  // ensureEmbeddingSchema owner-side custom write createEmbeddingTables uses.
  describe('embeddings.init (deferred:embeddings-init boot job)', () => {
    const embeddings = require('../embeddings');
    const MODEL = 'text-embedding-004';
    const VEC_TABLE = 'embedding_vec_gemini';
    let tmpDir;
    let originalGoogleKey;
    let originalExplicitModel;
    const vecReady = (() => { try { require('sqlite-vec'); return true; } catch { return false; } })();

    before(() => {
      originalGoogleKey = process.env.GOOGLE_API_KEY;
      originalExplicitModel = process.env.MEMDA_EMBEDDING_MODEL;
      process.env.GOOGLE_API_KEY = 'test-google-key'; // makes the cloud model "reachable" without a network call
      delete process.env.MEMDA_EMBEDDING_MODEL;
    });
    after(() => {
      if (originalGoogleKey === undefined) delete process.env.GOOGLE_API_KEY; else process.env.GOOGLE_API_KEY = originalGoogleKey;
      if (originalExplicitModel === undefined) delete process.env.MEMDA_EMBEDDING_MODEL; else process.env.MEMDA_EMBEDDING_MODEL = originalExplicitModel;
    });
    beforeEach(() => {
      tmpDir = freshBrain('embeddings');
      embeddings._resetForTesting();
      // An ACTIVE model selected by policy (source 'auto') whose vec table does not exist
      // yet — exactly the shape that made autoSelectProvider() try to CREATE it.
      brain.setKv('embedding:auto_policy', 'cloud_allowed');
      brain.setKv('embedding:active_model', MODEL);
      brain.setKv('embedding:selection_mode', 'auto');
    });
    afterEach(() => { brain.closeDb(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

    const vecTableExists = () => Boolean(brain.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(VEC_TABLE));

    it('under a read-only brain, init() completes ok and creates the vec table via brainCall(ensureEmbeddingSchema), no SQLITE_READONLY', { skip: !vecReady && 'sqlite-vec unavailable' }, async () => {
      assert.equal(vecTableExists(), false, 'precondition: vec table absent');
      const calls = [];
      const ok = await withSimulatedReadonly(calls, () => embeddings.init());
      assert.equal(ok, true, 'init() must complete under a read-only brain');
      const methodsSeen = new Set(calls.map((c) => c.method));
      assert.ok(methodsSeen.has('ensureEmbeddingSchema'), `vec-table creation must be routed as brainCall(ensureEmbeddingSchema); saw ${[...methodsSeen].join(',')}`);
      assert.equal(vecTableExists(), true, 'the routed write actually created the vec table');
    });

    it('under an RW brain, init() creates the vec table directly and never touches the owner client', { skip: !vecReady && 'sqlite-vec unavailable' }, async () => {
      assert.equal(vecTableExists(), false, 'precondition: vec table absent');
      const ok = await withOwnerCallForbidden(() => embeddings.init());
      assert.equal(ok, true);
      assert.equal(vecTableExists(), true);
    });
  });
});

// ── lib/brain-service inside a runtime child ────────────────────────────────
//
// `jobs.runNow` and the `jobs` scheduler job both run in a lib/runtime-process-pool
// child, forked with MEMDA_PROCESS_ROLE=<role> + MEMDA_BRAIN_OPEN=readonly
// (lib/runtime-process-pool.js). Inside that child NEITHER brain-service backend
// existed: the embedded test brain is off (no NODE_TEST_CONTEXT, no
// MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM) and the shared read-POOL client is installed
// only by the daemon's startBrainQueryService — so every chat() call from a prompt
// job threw MEMDA_QUERY_SERVICE_UNAVAILABLE ('Brain query service unavailable',
// the run-now `failed · internal`) and writeBrain had the same hole against
// getSharedBrainOwnerClient().
//
// The fix gives brain-service the child pattern lib/listening-service.js already
// used before it was deleted with the Listening product: reads fall back to
// the isolated read-only brain the child's own role opens,
// writes go to the parent daemon's brain owner via lib/parent-brain-owner-client.
// The role env is written in before() and restored in after() — never at module top
// level.
const CHILD_REPORT_TIMEOUT_MS = 20_000;

describe('lib/brain-service inside a runtime child', () => {
  const { cloneDb } = require('../tests/helpers/temp-brain-db');
  const parentOwner = require('../lib/parent-brain-owner-client');
  const { getSharedBrainReadPoolClient } = require('../lib/brain-read-pool-client');
  const { getSharedBrainOwnerClient } = require('../lib/brain-owner-worker-client');

  let dir;
  let savedRole;
  let savedAllow;
  let savedTestContext;
  let brainService;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-service-child-'));
    // Migrate as the role-less owner FIRST: a role-bearing process may not run the
    // migration ladder (lib/live-data-role-guard.js brainOpenMode), and the child
    // fallback below only ever READS this file.
    try { brain.closeDb(true); } catch { /* expected: no brain open yet */ }
    cloneDb(dir);
    brain.setOwner('name', 'BrainServiceChildOwner');
    // A second copy under the child's DEFAULT_DB_PATH name (MEMDA_DATA_DIR +
    // 'memda-brain.db') for the real-fork test below.
    brain.getDb().pragma('wal_checkpoint(TRUNCATE)');
    fs.copyFileSync(path.join(dir, 'brain.db'), path.join(dir, 'memda-brain.db'));

    savedRole = process.env.MEMDA_PROCESS_ROLE;
    savedAllow = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    savedTestContext = process.env.NODE_TEST_CONTEXT;
    // Both embedded-test-brain shortcuts must be OFF or the fallback under test is
    // never reached: MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM is unset, and node:test's
    // own NODE_TEST_CONTEXT marker (which `node --test` sets in every test FILE
    // process — a real runtime child never has it) is cleared for the duration.
    delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    delete process.env.NODE_TEST_CONTEXT;
    process.env.MEMDA_PROCESS_ROLE = 'memda-runtime-worker';
    brainService = require('../lib/brain-service');
  });

  after(() => {
    if (savedRole === undefined) delete process.env.MEMDA_PROCESS_ROLE;
    else process.env.MEMDA_PROCESS_ROLE = savedRole;
    if (savedAllow === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = savedAllow;
    if (savedTestContext === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = savedTestContext;
    try { brain.closeDb(true); } catch { /* expected: already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('readApi resolves against the isolated brain instead of throwing MEMDA_QUERY_SERVICE_UNAVAILABLE', async () => {
    assert.equal(getSharedBrainReadPoolClient(), null, 'precondition: no shared read-pool client outside the daemon');
    const value = await brainService.readApi('modelRegistryResolution', { input: 'x' });
    assert.equal(value.exact, null, 'an empty registry resolves nothing — but the call RESOLVED');
    assert.ok(Array.isArray(value.rows), 'the read actually ran against the isolated brain');
  });

  it('readBrain reads the isolated brain through the same fallback', async () => {
    assert.equal(await brainService.readBrain('getOwner', ['name']), 'BrainServiceChildOwner');
  });

  it('with the role unset it still throws MEMDA_QUERY_SERVICE_UNAVAILABLE', async () => {
    const role = process.env.MEMDA_PROCESS_ROLE;
    delete process.env.MEMDA_PROCESS_ROLE;
    try {
      await assert.rejects(
        () => brainService.readApi('modelRegistryResolution', { input: 'x' }),
        (err) => err.code === 'MEMDA_QUERY_SERVICE_UNAVAILABLE',
      );
      await assert.rejects(
        () => brainService.readBrain('getOwner', ['name']),
        (err) => err.code === 'MEMDA_QUERY_SERVICE_UNAVAILABLE',
      );
    } finally {
      process.env.MEMDA_PROCESS_ROLE = role;
    }
  });

  it('writeBrain forwards brainCall to the parent owner and never writes the read-only brain', async () => {
    assert.equal(getSharedBrainOwnerClient(), null, 'precondition: no owner client inside a child');
    const seen = [];
    const savedAvailable = parentOwner.isAvailable;
    const savedRequest = parentOwner.request;
    parentOwner.isAvailable = () => true;
    parentOwner.request = async (op, payload, options) => {
      seen.push({ op, payload, options });
      return { result: 'owner-applied' };
    };
    try {
      assert.equal(await brainService.writeBrain('setKv', ['probe', 'value']), 'owner-applied', 'the owner envelope is unwrapped');
      assert.deepEqual(seen, [{ op: 'brainCall', payload: { method: 'setKv', args: ['probe', 'value'] }, options: {} }]);
      assert.equal(brain.getKv('probe'), null, 'the child must never write its own read-only brain');
      // A bare (non-enveloped) owner reply is returned as-is.
      parentOwner.request = async () => 'bare';
      assert.equal(await brainService.writeBrain('setKv', ['probe', 'value']), 'bare');
    } finally {
      parentOwner.isAvailable = savedAvailable;
      parentOwner.request = savedRequest;
    }
  });

  it('a REAL forked runtime child reads through its own read-only brain', async () => {
    const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-service-child-script-'));
    const scriptPath = path.join(scriptDir, 'probe.js');
    const modulePath = path.join(__dirname, '..', 'lib', 'brain-service.js');
    const brainPath = path.join(__dirname, '..', 'brain.js');
    fs.writeFileSync(scriptPath, [
      `const brainModule = require(${JSON.stringify(brainPath)});`,
      `const { readApi } = require(${JSON.stringify(modulePath)});`,
      'const report = (msg) => { try { process.send(msg); } catch { /* expected: parent already gone */ } };',
      "process.on('uncaughtException', (e) => { report({ ok: false, code: e && e.code, message: String(e && e.message) }); process.exit(0); });",
      "readApi('modelRegistryResolution', { input: 'x' })",
      '  .then((value) => report({ ok: true, exact: value && value.exact, rows: Array.isArray(value && value.rows), readonly: brainModule.getDb().readonly }))',
      '  .catch((e) => report({ ok: false, code: e && e.code, message: String(e && e.message) }))',
      '  .then(() => { try { brainModule.closeDb(true); } catch { /* expected: nothing to close */ } process.exit(0); });',
      '',
    ].join('\n'));

    const child = require('node:child_process').fork(scriptPath, [], {
      cwd: path.join(__dirname, '..'),
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        MEMDA_PROCESS_ROLE: 'memda-runtime-worker',
        MEMDA_BRAIN_OPEN: 'readonly',
        MEMDA_DATA_DIR: dir,
      },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const report = await new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); fn(value); };
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* expected: already exited */ }
        done(reject, new Error('forked child did not report in time'));
      }, CHILD_REPORT_TIMEOUT_MS);
      child.once('message', (msg) => done(resolve, msg));
      child.once('error', (err) => done(reject, err));
      child.once('exit', (code, signal) => done(resolve, { ok: false, code: `CHILD_EXIT_${code == null ? signal : code}` }));
    });
    try { child.kill('SIGKILL'); } catch { /* expected: already exited */ }
    fs.rmSync(scriptDir, { recursive: true, force: true });

    assert.equal(report.ok, true, `child reported: ${JSON.stringify(report)}`);
    assert.equal(report.exact, null);
    assert.equal(report.rows, true);
    assert.equal(report.readonly, true, 'the in-child fallback reads a READ-ONLY handle');
  });
});
