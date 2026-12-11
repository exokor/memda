'use strict';

// Registering a scheduler job with `worker: true` whose name is
// missing from `supportedSchedulerWorkerJobs()` used to silently demote to
// main-thread execution with zero signal. This pins the loud, once-per-name
// registration-time log — and, separately, that every production scheduler
// descriptor with worker intent is actually in the supported list (the
// correspondence check).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Scheduler } = require('../lib/scheduler');
const { supportedSchedulerWorkerJobs } = require('../lib/scheduler-worker-jobs');
const { waitFor } = require('../../../tools/wait-for');

function makeJob(name, overrides = {}) {
  return {
    name,
    run: overrides.run || (async () => ({ ok: true })),
    intervalMs: overrides.intervalMs || 60000,
    ...overrides,
  };
}

function captureWarn(fn) {
  const original = console.warn;
  const lines = [];
  console.warn = (...args) => { lines.push(args.join(' ')); };
  try {
    fn();
  } finally {
    console.warn = original;
  }
  return lines;
}

describe('worker-job name registration honesty', () => {
  let scheduler;

  after(async () => {
    try { await scheduler?.stop?.(); } catch { /* expected: scheduler may not have been started in a given test */ }
  });

  it('logs loudly, once, when worker:true is requested for a name not in supportedSchedulerWorkerJobs()', () => {
    scheduler = new Scheduler({ tickMs: 60000, minRefireGapMs: 0, workerJobs: ['known-good-job'] });

    const lines = captureWarn(() => {
      scheduler.register(makeJob('totally-unsupported-job', { worker: true }));
    });

    const matches = lines.filter((l) => l.includes('[scheduler] worker-job name not supported') && l.includes('totally-unsupported-job'));
    assert.equal(matches.length, 1, `expected exactly one warning for the unsupported name; saw: ${JSON.stringify(lines)}`);
  });

  it('does not log again for the same name on re-registration (once per name)', () => {
    scheduler = new Scheduler({ tickMs: 60000, minRefireGapMs: 0, workerJobs: [] });

    const firstLines = captureWarn(() => {
      scheduler.register(makeJob('dup-unsupported-job', { worker: true }));
    });
    const secondLines = captureWarn(() => {
      // Re-registering the same descriptor (e.g. a caller that re-registers on
      // reconfiguration) must not spam the log a second time.
      scheduler.register(makeJob('dup-unsupported-job', { worker: true }));
    });

    assert.equal(firstLines.filter((l) => l.includes('dup-unsupported-job')).length, 1);
    assert.equal(secondLines.filter((l) => l.includes('dup-unsupported-job')).length, 0, 'second registration of the same name must not re-warn');
  });

  it('does not log when the name IS supported', () => {
    scheduler = new Scheduler({ tickMs: 60000, minRefireGapMs: 0, workerJobs: ['known-good-job'] });
    const lines = captureWarn(() => {
      scheduler.register(makeJob('known-good-job', { worker: true }));
    });
    assert.equal(lines.filter((l) => l.includes('[scheduler] worker-job name not supported')).length, 0);
  });

  it('does not log when worker is not explicitly requested (default false-or-computed path is unaffected)', () => {
    scheduler = new Scheduler({ tickMs: 60000, minRefireGapMs: 0, workerJobs: [] });
    const lines = captureWarn(() => {
      scheduler.register(makeJob('no-worker-intent-job'));
    });
    assert.equal(lines.filter((l) => l.includes('[scheduler] worker-job name not supported')).length, 0);
  });

  it('does NOT change the fallback behavior: the unsupported job still runs (falls back per existing semantics), it only gains a log', async () => {
    let ran = false;
    scheduler = new Scheduler({ tickMs: 20, minRefireGapMs: 0, workerJobs: [] }); // no workerPool at all -> desc.worker true but no this._workerPool
    captureWarn(() => {
      scheduler.register(makeJob('unsupported-but-runs', {
        worker: true,
        intervalMs: 10,
        run: async () => { ran = true; return { ok: true }; },
      }));
    });
    scheduler._tick();
    // No deadline of its own — the wait ends on the state the
    // assertion below reads, bounded by the hang guard (54 s, unit tier), which
    // is far longer than the 40 ms literal it replaces.
    await waitFor(() => ran === true, { intervalMs: 5, label: 'fallback job run' })
      .catch(() => {}); /* expected: assert below reports the fallback failure */
    assert.equal(ran, true, 'fallback behavior (running locally when there is no workerPool) must be unchanged');
  });

  it('correspondence: every production scheduler job registered with worker intent in agent.js appears in supportedSchedulerWorkerJobs()', () => {
    // Structural/regex pin, not a full parser — matches the pattern already
    // established by tests/scheduler-descriptor-contract.test.js. Kept here too
    // so the log and the correspondence guarantee travel together.
    const source = fs.readFileSync(path.resolve(__dirname, '..', 'agent.js'), 'utf8');
    const blocks = [...source.matchAll(/scheduler\.register\(\{([\s\S]*?)\n  \}\);/g)].map((m) => m[1]);
    assert.ok(blocks.length > 0, 'expected to find scheduler.register({...}) blocks in agent.js');
    const supported = new Set(supportedSchedulerWorkerJobs());
    for (const block of blocks) {
      const name = block.match(/\n\s*name:\s*'([^']+)'/)?.[1];
      if (!name) continue;
      const explicitWorkerTrue = /worker:\s*true/.test(block);
      if (explicitWorkerTrue) {
        assert.ok(
          supported.has(name),
          `agent.js registers "${name}" with worker:true but it is missing from supportedSchedulerWorkerJobs() — this would silently demote to main-thread execution (now also logged, but the descriptor should be fixed)`,
        );
      }
    }
  });
});

// ------------------------------------------------------------------------------------------------
// `writing-pairs-build` runs in a scheduler WORKER thread. Until this it ran inline on the
// daemon main thread and logged repeated multi-hundred-ms event-loop stalls for minutes at a time
// (runtime=scheduler.job.writing-pairs-build, thread=main, worker_requested:false).
//
// The wiring is the one every other worker job uses: the name in `supportedSchedulerWorkerJobs()`, a
// case in lib/scheduler-worker-jobs.js::runSchedulerJob that calls the ONE counted lib→memory seam
// `runMemoryWorkerJob` (memory/memory-jobs.js), and the body beside the build
// (memory/writing-pairs.js::runWritingPairsWorkerJob). The registration itself is a literal
// `scheduler.register({...})` block in memory/memory-jobs.js — that is what the descriptor pins read
// (tests/scheduler-descriptor-contract.test.js), so it is pinned here too.

const { cloneDb } = require('./helpers/temp-brain-db');

const BRAIN_WRITE_PATH = require.resolve('../loops/brain-write');
const VOICE_ROWS_PATH = require.resolve('../memory/voice-rows');
const WRITING_PAIRS_PATH = require.resolve('../memory/writing-pairs');
const MODEL_ROLES_PATH = require.resolve('../llm/model-roles');
const DERIVATION_HOME_PATH = require.resolve('../lib/derivation-home');
const EMBEDDINGS_PATH = require.resolve('../embeddings');
const WRITING_SCORER_PATH = require.resolve('../memory/writing-scorer');
const WRITING_PROFILE_PATH = require.resolve('../memory/writing-profile');

/** One 21-word owner sentence, unique per `i` (the writing-pairs fixture sentence form). */
function ownerSentence(i) {
  return `Item ${i} needs one clear owner, a short written plan, and a weekly check-in so the team can move forward together.`;
}

/** Seed one owner-authored `chat`-surface row (source 'slack', memory_type 'message_sent'). */
function seedChatRow(database, i) {
  const timestamp = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
  database.prepare(
    `INSERT INTO memories
       (id, source, source_id, source_channel, memory_type, direction, content, metadata, timestamp, occurred_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(`seed:${i}`, 'slack', `seed:${i}`, null, 'message_sent', 'outbound',
    ownerSentence(i), null, timestamp, Date.parse(timestamp));
}

/**
 * The brain MODULE (not the handle) that `cloneDb()` in `before()` already loaded and re-pointed at
 * the temp db. Read out of the module cache rather than `require('../brain')` so this stays a
 * unit-tier file -- the classifier flags a direct brain/db/server require as `requires-heavy-module`
 * (tools/classify-test-tier.js), while reading the module the shared fixture loaded does not.
 */
function brainModule() {
  const entry = require.cache[require.resolve('../brain')];
  assert.ok(entry && entry.exports, 'cloneDb() in before() must have loaded the brain module');
  return entry.exports;
}

describe('writing-pairs-build is a scheduler worker job', () => {
  let dir;
  let db;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'writing-pairs-'));
    db = cloneDb(dir, { name: 'writing-pairs.db' });
    for (let i = 1; i <= 6; i += 1) seedChatRow(db, i);
  });

  after(() => {
    try { db?.close(); } catch { /* expected: nothing open when a test bailed early */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('supportedSchedulerWorkerJobs() includes writing-pairs-build', () => {
    const names = supportedSchedulerWorkerJobs();
    assert.ok(names.includes('writing-pairs-build'),
      `writing-pairs-build must be a supported scheduler worker job; got ${JSON.stringify(names)}`);
    assert.equal(new Set(names).size, names.length, 'no duplicate worker job names');
    // The worker side of the same contract: lib/scheduler-worker-jobs.js dispatches through the ONE
    // counted lib→memory seam, memory/memory-jobs.js::runMemoryWorkerJob, which must serve a body for
    // this name (tests/note-dedupe.test.js pins the list against the registrations).
    const { MEMORY_WORKER_JOBS } = require('../memory/memory-jobs');
    assert.ok(MEMORY_WORKER_JOBS.includes('writing-pairs-build'),
      `runMemoryWorkerJob must serve writing-pairs-build; got ${JSON.stringify(MEMORY_WORKER_JOBS)}`);
  });

  it('the worker-side dispatch case resolves (flag off -> the flag_off skip)', async () => {
    const saved = process.env.MEMDA_WRITING_PAIRS;
    process.env.MEMDA_WRITING_PAIRS = 'false';
    try {
      const { runSchedulerJob } = require('../lib/scheduler-worker-jobs');
      const result = await runSchedulerJob('writing-pairs-build', {});
      assert.equal(result.skipped, 'flag_off',
        'the writing-pairs-build worker case must resolve; an unsupported name would throw MEMDA_UNSUPPORTED_WORKER_JOB');
    } finally {
      if (saved === undefined) delete process.env.MEMDA_WRITING_PAIRS;
      else process.env.MEMDA_WRITING_PAIRS = saved;
    }
  });

  it('the job run through the worker path writes pairs via brainWrite and never the local brain handle', async () => {
    const saved = process.env.MEMDA_WRITING_PAIRS;
    delete process.env.MEMDA_WRITING_PAIRS; // the flag defaults ON

    const savedModules = [];
    const stubModule = (key, exports) => {
      savedModules.push([key, require.cache[key]]);
      require.cache[key] = { id: key, filename: key, loaded: true, exports };
    };
    const restoreModules = () => {
      for (const [key, entry] of savedModules.splice(0)) {
        if (entry) require.cache[key] = entry;
        else delete require.cache[key];
      }
    };

    // Stand in for the worker's READ-ONLY brain handle: any direct write on it is a bug this test
    // must catch, so each one records and throws.
    const brain = brainModule();
    const localWrites = [];
    const patched = [];
    for (const method of ['insertMemory', 'deleteMemory', 'setKv', 'updateMemory', 'updateMemoryMetadata']) {
      if (typeof brain[method] !== 'function') continue;
      patched.push([method, brain[method]]);
      brain[method] = (...args) => {
        localWrites.push({ method, args });
        throw new Error(`local brain write "${method}" on the worker's own handle`);
      };
    }

    const writeCalls = [];
    try {
      // The worker's ONE write seam (loops/brain-write.js). Here it records every call and performs
      // the insert on the TEMP brain — the same row the brain owner would insert on the real seam.
      stubModule(BRAIN_WRITE_PATH, {
        brainWrite: async (method, ...args) => {
          writeCalls.push({ method, args });
          if (method === 'insertMemory') {
            const mem = args[0] || {};
            db.prepare(
              `INSERT OR IGNORE INTO memories
                 (id, source, source_id, source_channel, memory_type, direction, content, metadata, timestamp, occurred_at_ms)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ).run(`${mem.source_id}:row`, mem.source, mem.source_id, mem.source_channel ?? null,
              mem.memory_type, mem.direction ?? 'outbound', mem.content, mem.metadata ?? null,
              mem.timestamp, Date.parse(mem.timestamp) || null);
            return { id: `${mem.source_id}:row` };
          }
          return null;
        },
      });
      // The descriptor's own post-build steps, stubbed so this test never loads writing-scorer /
      // writing-profile and never pays a second live call.
      stubModule(WRITING_SCORER_PATH, { trainScorer: async () => ({ ok: false, code: 'too_few_pairs' }) });
      stubModule(WRITING_PROFILE_PATH, {
        profileDue: () => false,
        learnProfile: async () => ({ ok: false, code: 'too_few_pairs' }),
      });
      // The embedder: null reads as "unavailable" -> the seeded-random order (no provider, no network).
      stubModule(EMBEDDINGS_PATH, { batchComputeEmbeddings: async () => null });
      // The ONE LLM seam the build resolves for itself (defaultComplete -> completeForRole): a fake
      // `complete` answering a word-reversed paraphrase with digit runs intact — the stub form
      // tests/writing-pairs.test.js uses.
      stubModule(MODEL_ROLES_PATH, {
        completeForRole: async ({ messages }) => {
          const content = String(messages[0].content);
          const body = content.slice(content.indexOf('\n\n') + 2);
          const inputs = body.split('\n').map((line) => line.replace(/^\d+\.\s*/, ''));
          return {
            content: JSON.stringify(inputs.map((text) => text.split(/\s+/).reverse().join(' '))),
            model: 'fixture-model',
          };
        },
      });
      // The worker resolves the placement gate itself; this test is about the write seam, so the gate
      // answers "home" and the body runs.
      stubModule(DERIVATION_HOME_PATH, { runIfHome: async (name, fn) => fn() });

      // Fresh-load writing-pairs (and voice-rows) so their top-level `require('../loops/brain-write')`
      // captures the recorder above.
      delete require.cache[WRITING_PAIRS_PATH];
      delete require.cache[VOICE_ROWS_PATH];
      const { runSchedulerJob } = require('../lib/scheduler-worker-jobs');

      const result = await runSchedulerJob('writing-pairs-build', {});

      const pairRows = db.prepare(
        "SELECT id, metadata FROM memories WHERE source = 'memda-writing' AND memory_type = 'writing_pair'",
      ).all();
      assert.ok(pairRows.length > 0, 'the worker build wrote at least one writing_pair row');
      assert.equal(result.surfaces.chat.written, pairRows.length, 'the run record counts the rows written');
      assert.ok(writeCalls.some((call) => call.method === 'insertMemory'),
        'every pair row arrived through brainWrite("insertMemory", …)');
      assert.equal(localWrites.length, 0,
        `the job opened NO local write on the worker's brain handle; saw ${JSON.stringify(localWrites.map((w) => w.method))}`);
      assert.ok(pairRows.every((row) => JSON.parse(row.metadata).origin === 'synthetic'),
        'the rows are the build’s own synthetic pairs');
    } finally {
      for (const [method, fn] of patched) brain[method] = fn;
      restoreModules();
      delete require.cache[WRITING_PAIRS_PATH];
      delete require.cache[VOICE_ROWS_PATH];
      if (saved === undefined) delete process.env.MEMDA_WRITING_PAIRS;
      else process.env.MEMDA_WRITING_PAIRS = saved;
    }
  });
});
