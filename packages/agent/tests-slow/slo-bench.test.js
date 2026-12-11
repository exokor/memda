'use strict';

// Clock-free SLO benches (clock-and-load-independent-tests "SLO → BENCH"): one file
// for every latency SLO the burn-down moves out of the gate, so the count of tests-slow/ files
// stays flat. Each `describe` names the gate file its verdict came from.
//
// Why they moved: a "stays below N ms" verdict is a latency SLO for the main thread, not a
// property the code can be proven to have on a shared, loaded host. The gate
// file keeps the functional verdicts and a structural proof of the property; the measurements
// are PRINTED here next to the old bounds, and nothing here compares them.
//
// This file is the non-gating tests-slow/ lane: run it with
//   node tests/run-hermetic.js tests-slow/slo-bench.test.js
// It is never selected by --commit/--fast/--full and never fails on host speed.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { cpuMsOf } = require('../../../tools/test-timing');

const {
  ActionMemoryWriterClient,
  buildLiveActionMemoryEntry,
} = require('../lib/action-memory-writer-client');

const REAL_CHILD_STARTUP_TIMEOUT_MS = 30_000;

function tempPaths(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, dbPath: path.join(dir, 'action-memory.db'), artifactsDir: path.join(dir, 'artifacts') };
}

// From tests-integration/action-memory-live-writer.test.js (batch 29).
describe('action-memory enqueue', () => {
  test('bench: first enqueue CPU time (prior bound 5 ms)', async () => {
    const paths = tempPaths('memda-action-memory-bench-first-');
    const client = new ActionMemoryWriterClient({
      ...paths, maxPending: 1, startupTimeoutMs: REAL_CHILD_STARTUP_TIMEOUT_MS, logger: { warn() {}, error() {} },
    });
    try {
      await client.start();
      const { result: accepted, cpuMs } = cpuMsOf(() => client.enqueueToolOutcome({
        sessionId: 's', toolCallId: 'a', tool: 'read_file', input: { file_path: 'a.js' }, outcome: { success: true },
      }));
      assert.equal(accepted, true);
      console.log(`[bench] action-memory first enqueue ${JSON.stringify({ cpuMs: Number(cpuMs.toFixed(3)), priorBoundMs: 5 })}`);
      await client.drain();
    } finally {
      await client.close().catch(() => {});
      fs.rmSync(paths.dir, { recursive: true, force: true });
    }
  });

  test('bench: near-limit enqueue CPU time across interleaved sessions (prior bounds p95 5 ms, max 20 ms)', async () => {
    const paths = tempPaths('memda-action-memory-bench-near-limit-');
    const client = new ActionMemoryWriterClient({
      ...paths, maxPending: 256, startupTimeoutMs: REAL_CHILD_STARTUP_TIMEOUT_MS, logger: { warn() {}, error() {} },
    });
    const nearLimit = {
      tool: 'apply_patch',
      input: { patch_text: 'p'.repeat(7000), old_string: 'o'.repeat(2200), new_string: 'n'.repeat(2200) },
      context: { taskText: 't'.repeat(1400), repoKey: 'repo-perf', intent: 'edit' },
      outcome: { success: true, status: 'succeeded' },
    };
    try {
      const bytes = Buffer.byteLength(JSON.stringify(buildLiveActionMemoryEntry({ ...nearLimit, sessionId: 'warm', toolCallId: 'warm' })), 'utf8');
      assert.ok(bytes >= 12 * 1024 && bytes <= 16 * 1024, `fixture must exercise near-limit serialization, got ${bytes} bytes`);
      await client.start();
      for (let index = 0; index < 8; index += 1) {
        assert.equal(client.enqueueToolOutcome({ ...nearLimit, sessionId: 'warm', toolCallId: `warm-${index}` }), true);
      }
      await client.drain();
      const durations = [];
      for (let batch = 0; batch < 6; batch += 1) {
        for (let index = 0; index < 16; index += 1) {
          const { result: accepted, cpuMs } = cpuMsOf(() => client.enqueueToolOutcome({
            ...nearLimit, sessionId: `parallel-session-${index % 8}`, toolCallId: `batch-${batch}-call-${index}`,
          }));
          assert.equal(accepted, true);
          durations.push(cpuMs);
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
      const sorted = durations.toSorted((a, b) => a - b);
      const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
      console.log(`[bench] action-memory near-limit enqueue ${JSON.stringify({
        samples: sorted.length, bytes, p95Ms: Number(p95.toFixed(3)), maxMs: Number(sorted.at(-1).toFixed(3)),
        priorP95BoundMs: 5, priorMaxBoundMs: 20,
      })}`);
      await client.drain();
    } finally {
      await client.close().catch(() => {});
      fs.rmSync(paths.dir, { recursive: true, force: true });
    }
  });
});

// From tests-integration/workflow-routing.test.js (batch 33). The gate keeps the property that
// makes the cached path cheap: every repeat is a prompt-cache hit and none re-embeds.
describe('workflow-match cached resolution', () => {
  test('bench: cached non-matching workflow resolution per call (prior bound 30 ms)', async () => {
    const brain = require('../brain');
    const service = require('../routing/workflow-service');
    const matcher = require('../routing/workflow-matcher');
    const { cloneDb } = require('../tests/helpers/temp-brain-db');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-workflow-match-bench-'));
    try {
      try { brain.closeDb(true); } catch { /* expected: nothing open yet */ }
      cloneDb(dir, { name: 'brain.db', brainModule: brain });
      matcher.clearMatcherCaches();
      await service.seedTemplates(brain);
      matcher.resolveWorkflowMatch(brain, 'hello there', { log: false });
      const calls = 100;
      const started = performance.now();
      for (let i = 0; i < calls; i++) matcher.resolveWorkflowMatch(brain, 'hello there', { log: false });
      const perCallMs = (performance.now() - started) / calls;
      console.log(`[bench] workflow-match cached resolution ${JSON.stringify({
        calls, perCallMs: Number(perCallMs.toFixed(3)), priorBoundMs: 30,
      })}`);
    } finally {
      try { brain.closeDb(true); } catch { /* expected: already closed */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// From tests-integration/worker-thread-pool.test.js (batch 24). The gate keeps the structural
// proof that the 50 MiB result is refused by the CHILD (the parent's own rejection counter
// stays 0); this prints the event-loop delay the old `max < 200 ms` bound compared.
describe('worker-thread-pool oversized-result refusal', () => {
  test('bench: main event-loop delay while the runtime worker refuses a 50 MiB result (prior bound 200 ms)', async () => {
    const { monitorEventLoopDelay } = require('node:perf_hooks');
    const { WorkerThreadPool } = require('../lib/worker-thread-pool');
    const pool = new WorkerThreadPool({
      name: 'runtime-result-bound-bench',
      workerPath: path.resolve(__dirname, '..', 'workers', 'runtime-worker.js'),
      size: 1,
      maxResultBytes: 1024 * 1024,
      workerData: { testOps: true },
      logger: { log() {}, warn() {}, error() {} },
    });
    const histogram = monitorEventLoopDelay({ resolution: 10 });
    try {
      await pool.start();
      histogram.enable();
      const refused = await pool.request('__testLargeResult', { bytes: 50 * 1024 * 1024 }).then(() => false, (error) => error.code === 'MEMDA_WORKER_RESULT_TOO_LARGE');
      histogram.disable();
      assert.equal(refused, true);
      console.log(`[bench] worker-thread-pool 50 MiB refusal ${JSON.stringify({
        maxDelayMs: Number((Number(histogram.max) / 1e6).toFixed(3)), priorBoundMs: 200,
      })}`);
    } finally {
      histogram.disable();
      await pool.close();
    }
  });
});

// From tests-integration/mempalace-gaps-v3.test.js (batch 31). The gate keeps the behavioural
// proof (no match on 5000 chars, a real match still found, the file timeout as hang guard);
// this prints the CPU the old `< 1 s` bound compared.
describe('entity-link-planner likeMatcher attacker-shaped pattern', () => {
  test('bench: likeMatcher CPU on %a×30! against 5000 chars (prior bound 1000 ms)', () => {
    const { likeMatcher } = require('../extraction/entity-link-planner');
    const match = likeMatcher('%a'.repeat(30) + '!');
    const { result, cpuMs } = cpuMsOf(() => match('a'.repeat(5000)));
    assert.equal(result, false);
    console.log(`[bench] likeMatcher attacker-shaped ${JSON.stringify({
      cpuMs: Number(cpuMs.toFixed(3)), priorBoundMs: 1000,
    })}`);
  });
});

// From tests-integration/governor-control-plane.test.js (batch 36). The gate keeps the
// structural proof (the status path never reaches requestRuntimeWorker, brain stats or CTM
// health); this prints the warm p95 the old `p95 < 50 ms` bound compared.
describe('governor-control-plane warm status', () => {
  test('bench: warm memda_memory_status p95 over 20 calls (prior bound 50 ms)', async (t) => {
    const prior = {
      MEMDA_PROCESS_ROLE: process.env.MEMDA_PROCESS_ROLE,
      MEMDA_CTM_API: process.env.MEMDA_CTM_API,
      CTM_DB_PATH: process.env.CTM_DB_PATH,
    };
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-governor-bench-'));
    process.env.MEMDA_PROCESS_ROLE = 'memda-daemon';
    process.env.MEMDA_CTM_API = '0';
    process.env.CTM_DB_PATH = path.join(tmpDir, 'absent-ctm.db');
    const brain = require('../brain');
    const { cloneDb } = require('../tests/helpers/temp-brain-db');
    try { brain.closeDb(true); } catch { /* expected: no brain open yet in this process */ }
    cloneDb(tmpDir, { name: 'brain.db', brainModule: brain });
    t.after(() => {
      try { brain.closeDb(true); } catch { /* expected: already closed */ }
      fs.rmSync(tmpDir, { recursive: true, force: true });
      for (const [key, value] of Object.entries(prior)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    delete require.cache[require.resolve('../mcp-server')];
    const { executeTool } = require('../mcp-server');
    await executeTool('memda_memory_status', {});
    const samples = [];
    for (let index = 0; index < 20; index += 1) {
      const started = performance.now();
      await executeTool('memda_memory_status', {});
      samples.push(performance.now() - started);
    }
    samples.sort((a, b) => a - b);
    console.log(`[bench] governor-control-plane warm status ${JSON.stringify({
      p95Ms: Number(samples[Math.ceil(samples.length * 0.95) - 1].toFixed(3)), priorBoundMs: 50,
    })}`);
  });
});

// From tests-integration/session-context-page-scale.test.js (batch 37). The gate keeps the
// row/byte assertions and the EXPLAIN QUERY PLAN proof (SEARCH ... USING INDEX, no temp
// B-tree); this prints the newest-page latency the old `elapsed < 750 ms` bound compared.
describe('session-context-page newest page', () => {
  test('bench: newest keyset page over a 10,000-message session (prior bound 750 ms)', () => {
    const Database = require('better-sqlite3');
    const { readSessionEnvelopePage } = require('../memory/session-context-page');
    const { ensureConversationStoreV2 } = require('@memda/ctm/lib/conversation-store-v2');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-slo-page-scale-'));
    const db = new Database(path.join(dir, 'range.db'));
    try {
      db.pragma('journal_mode = WAL');
      ensureConversationStoreV2(db);
      const item = db.prepare(`
        INSERT INTO conversation_text_items_v2
          (stable_key,session_id,turn_id,kind,text,content_hash,provider,model,created_at_ms)
        VALUES (?,?,?,?,?,?,?,?,?)
      `);
      const placement = db.prepare(`
        INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key,visible)
        VALUES (?,?,?,1)
      `);
      db.transaction(() => {
        for (let index = 0; index < 10_000; index += 1) {
          const stableKey = `scale:${index}`;
          item.run(stableKey, 'scale', `turn-${Math.floor(index / 2)}`,
            index % 2 === 0 ? 'user_prompt' : 'assistant_final', `message ${index}`,
            Buffer.alloc(32, index % 251), 'codex', index % 2 ? 'gpt' : null, 1_700_000_000_000 + index);
          placement.run('scale', stableKey, String(index).padStart(16, '0'));
        }
      })();
      const started = performance.now();
      const page = readSessionEnvelopePage(db, {
        session_id: 'scale', direction: 'older', turn_limit: 20, byte_limit: 64 * 1024,
        cursor_secret: 'scale-test-cursor-secret',
      });
      const elapsedMs = performance.now() - started;
      assert.equal(page.ok, true);
      console.log(`[bench] session-context-page newest page ${JSON.stringify({
        elapsedMs: Number(elapsedMs.toFixed(3)), priorBoundMs: 750, messages: page.messages.length,
      })}`);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// From tests/provider-error-classification.test.js (batch 38). The gate keeps the behavioural
// proof (every adversarial payload classifies without throwing and never defaults to
// retryable); this prints the CPU the old `elapsedMs < 15000` bound compared.
describe('provider-error-classification adversarial payloads', () => {
  test('bench: classify the abuse payload matrix (prior bound 15000 ms)', () => {
    const { classifyProviderError } = require('../llm/provider-error');
    const deepNested = (() => {
      let obj = { message: 'deep model invalid_request_error' };
      for (let i = 0; i < 500; i += 1) obj = { child: obj };
      return JSON.stringify(obj);
    })();
    const baseMessages = [
      '', ' ', '.'.repeat(500), 'model'.repeat(1000), 'invalid_request_error'.repeat(500),
      `${'x'.repeat(1024 * 1024)} model invalid`, deepNested,
      '"type":"invalid_request_error"'.repeat(50), '日本語のエラーメッセージ：モデルが利用できません。',
      '  control chars model invalid', `in order to access this model${'.'.repeat(1000)}data retention`,
      JSON.stringify({ error: { message: 'x'.repeat(10000), type: 'invalid_request_error' } }),
      '{"error":{"message":"in order to access this model' + '\\n'.repeat(200) + 'data retention enabled.","type":"invalid_request_error"}}',
      'model'.repeat(50) + '.' + 'invalid_request_error'.repeat(50),
    ];
    const statuses = [undefined, null, 0, 100, 200, 400, 401, 403, 404, 429, 500, 503, 529, 999, -1, NaN];
    const warn = console.warn;
    console.warn = () => {};
    try {
      const { result: payloads, cpuMs } = cpuMsOf(() => {
        for (const msg of baseMessages) {
          for (const status of statuses) {
            const err = new Error(msg);
            if (status !== undefined) err.status = status;
            classifyProviderError(err, { provider: 'anthropic', model: 'claude-fable-5' });
          }
        }
        return baseMessages.length * statuses.length;
      });
      console.log(`[bench] provider-error-classification adversarial payloads ${JSON.stringify({
        payloads, cpuMs: Number(cpuMs.toFixed(3)), priorBoundMs: 15000,
      })}`);
    } finally {
      console.warn = warn;
    }
  });
});
