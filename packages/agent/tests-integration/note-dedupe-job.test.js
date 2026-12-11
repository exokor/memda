'use strict';

// The `note-maintenance` JOB — its scheduler descriptor, its run record, its no-op flag and the promise
// that nothing is deleted and no note is rewritten.
//
// Driven through the descriptor's own `run()`, so the placement guard, the injected kv store and the
// run record are all exercised as the scheduler will call them. No model call is ever made.
//
// Fixture policy: real temp brain via the shared `cloneDb` helper (H-4: one initDb per file, in
// `before`). Every id is invented; the bodies carry ZZ-MARKER-7 so a leak of note text is visible.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cloneDb } = require('../tests/helpers/temp-brain-db');
const brain = require('../brain.js');
const {
  noteMaintenanceJobDescriptor, NOTE_MAINTENANCE_JOB, START_DELAY_MS,
  LAST_RUN_KEY, PROPOSALS_KEY, CHECKPOINT_KEY,
  NOTE_MAINTENANCE_WORKER_TIMEOUT_MS, NOTE_MAINTENANCE_BUDGET_MARGIN_MS, CONTINUE_DELAY_MS,
} = require('../memory/note-dedupe');
const { DAY_MS } = require('../lib/source-freshness');
// The job's own default seam resolves `llm/model-roles`.completeForRole AT CALL TIME, so the one test
// that drives the DESCRIPTOR (and therefore the default seam) stubs the module property — the pattern
// tests-integration/dictation-refine-route.test.js uses (save in before(), restore in after()).
const modelRoles = require('../llm/model-roles');

const MARKER = 'ZZ-MARKER-7';
const quiet = { warn: () => {}, log: () => {}, error: () => {} };

let tmpDir;
let seq = 0;
let originalCompleteForRole;

function fileRow({ project = 'proj-a', source = 'claude-memory', revision = 'r1', body }) {
  seq += 1;
  return brain.insertKnowledge({
    category: 'preference', subject: 'Test Owner', predicate: `native:${project}/n${seq}`,
    object: `object ${seq}`, extraction_method: 'memory-file',
    metadata_json: JSON.stringify({
      source, source_project: project, file: `/x/${project}/n${seq}.md`, source_id: `${project}/n${seq}.md`,
      source_revision: revision, body: body || `Body of n${seq}.`,
    }),
  }).id;
}

function canonicalRow({ scope = { kind: 'global', id: 'owner' }, summary, revision = 1 }) {
  seq += 1;
  return brain.insertKnowledge({
    category: 'preference', subject: scope.id, predicate: `k/n${seq}`, object: summary || `summary ${seq}`,
    extraction_method: 'agent-memory',
    metadata_json: JSON.stringify({
      agent_memory: {
        version: 1, type: 'preference', key: `k/n${seq}`, summary: summary || `summary ${seq}`,
        body: null, why: null, how_to_apply: null, scope, revision, policy_version: 3,
        scope_verified: true, origin: 'summarized',
      },
    }),
  }).id;
}

const rows = () => brain.getDb().prepare(
  'SELECT id, status, object, metadata_json, superseded_by FROM knowledge ORDER BY rowid',
).all();

// A descriptor whose kv store is a Map, so every write key is observable.
function job({ deps = {}, runIfHome = (name, fn) => fn() } = {}) {
  return noteMaintenanceJobDescriptor({ runIfHome, log: quiet, deps });
}

const mapStore = (kv, writes = []) => ({
  getKv: (key) => (kv.has(key) ? kv.get(key) : null),
  setKv: (key, value) => { writes.push(key); kv.set(key, value); },
});

// A complete() that never runs the real model: it answers every pair "not the same".
const noSame = (counter) => async () => { counter.calls += 1; return JSON.stringify([{ pair: 1, same: false }]); };

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'note-dedupe-job-'));
  cloneDb(tmpDir, { brainModule: brain, name: 'brain.db' });
  brain.setOwner('name', 'Test Owner');
  originalCompleteForRole = modelRoles.completeForRole;
});

after(() => {
  modelRoles.completeForRole = originalCompleteForRole;
  try { brain.closeDb(); } catch { /* expected: db may already be closed */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  brain.getDb().exec('DELETE FROM knowledge;');
});

describe('the job descriptor', () => {
  it('is the daily home job with the boot-stagger start delay', () => {
    const d = job();
    assert.equal(d.name, NOTE_MAINTENANCE_JOB);
    assert.equal(d.name, 'note-maintenance');
    assert.equal(d.placement, 'home', 'the same placement rule as the file notes it maintains');
    assert.equal(d.intervalMs, DAY_MS, 'daily');
    assert.equal(d.startDelayMs, START_DELAY_MS);
    // 4 min 30 s: the latest value tests/agent-scheduler-stagger.test.js allows inside the first 5
    // minutes of boot for the `llm_background` pool (300000 ms is agent-benchmark's slot).
    assert.equal(d.startDelayMs, 270 * 1000);
    assert.ok(d.startDelayMs < 5 * 60 * 1000, 'inside the boot-stagger window');
    assert.equal(d.networkClass, 'llm');
    assert.equal(typeof d.run, 'function');
    assert.equal(typeof d.onError, 'function');
    // The job used to carry NO worker timeout, so lib/scheduler.js:400-407 handed it
    // the 120 s default, the runtime db-process pool killed the first (unbounded) run at 120 s and every
    // run started over. The descriptor now states its own boundary — far above the measured cost.
    assert.equal(d.workerTimeoutMs, NOTE_MAINTENANCE_WORKER_TIMEOUT_MS);
    assert.ok(d.workerTimeoutMs > 120 * 1000, 'above the 120 s default that killed the first run');
    assert.deepEqual(d.workerPayload, { workerTimeoutMs: d.workerTimeoutMs },
      'the worker body is given the same timeout, so both run paths derive the same budget');
  });

  it('the budget it hands the run is below its own workerTimeoutMs', async () => {
    const seen = [];
    const recorded = { at: new Date().toISOString(), complete: true, sets_done: 0, sets_remaining: 0 };
    const d = job();
    const out = await job({
      deps: { runNoteMaintenance: async (args) => { seen.push(args); return recorded; } },
    }).run();

    assert.equal(seen.length, 1, 'the descriptor drives the run');
    assert.equal(seen[0].deps.budgetMs, NOTE_MAINTENANCE_WORKER_TIMEOUT_MS - NOTE_MAINTENANCE_BUDGET_MARGIN_MS,
      'derived in ONE place (note-dedupe.noteMaintenanceBudgetMs) from the descriptor\'s own timeout');
    assert.ok(seen[0].deps.budgetMs < d.workerTimeoutMs, 'below the worker timeout, so the final writes fit inside it');
    assert.ok(seen[0].deps.budgetMs > 0);
    assert.equal(out._continue, undefined);
  });

  it('a run that left a backlog asks the scheduler to come back sooner', async () => {
    const partial = await job({
      deps: {
        runNoteMaintenance: async () => ({
          at: new Date().toISOString(), complete: false, sets_done: 2, sets_remaining: 5,
        }),
      },
    }).run();
    assert.equal(partial._continue, true, 'the next slice must not wait a day');
    assert.equal(partial._continueDelayMs, CONTINUE_DELAY_MS);
    assert.ok(partial._continueDelayMs >= 2000, 'lib/scheduler.js MIN_REFIRE_GAP_MS is the floor it is honoured above');
    assert.equal(partial.sets_remaining, 5, 'the run record is passed through untouched');

    const stalled = await job({
      deps: { runNoteMaintenance: async () => ({ at: new Date().toISOString(), complete: false, sets_done: 0 }) },
    }).run();
    assert.equal(stalled._continue, undefined, 'a run that finished nothing must not hot-loop');
  });

  it('is registered with literal pin fields equal to the descriptor\'s (the structural pins read source)', () => {
    // The registration site in memory/memory-jobs.js spells name, placement,
    // intervalMs and startDelayMs LITERALLY, the way `memory-consolidation` does, so
    // tests-integration/job-placement.test.js, tests/agent-scheduler-stagger.test.js and
    // tests/scheduler-descriptor-contract.test.js can read them out of the file's source. This keeps
    // the literals and the descriptor from drifting apart.
    const source = fs.readFileSync(path.join(__dirname, '..', 'memory', 'memory-jobs.js'), 'utf8');
    const block = source.match(/\.\.\.noteMaintenance,[\s\S]*?\n  \}\);/);
    assert.ok(block, 'the note-maintenance registration block is in memory-jobs.js');
    const literalString = (prop) => {
      const m = block[0].match(new RegExp(`\\n\\s*${prop}:\\s*'([^']+)'`));
      assert.ok(m, `${prop} is written as a literal string at the registration site`);
      return m[1];
    };
    const product = (expr) => expr.split('*').map((part) => Number(part.trim())).reduce((a, b) => a * b, 1);
    const d = job();
    assert.equal(literalString('name'), d.name);
    assert.equal(literalString('placement'), d.placement);
    for (const prop of ['intervalMs', 'startDelayMs']) {
      const literal = block[0].match(new RegExp(`\\n\\s*${prop}:\\s*([\\d\\s*]+)`));
      assert.ok(literal, `${prop} is written as a literal at the registration site`);
      assert.equal(product(literal[1]), d[prop], `${prop} literal matches the descriptor`);
    }

    // …and the REAL registration call carries the descriptor's fields.
    const seen = [];
    require('../memory/memory-jobs').registerMemoryJobs({
      scheduler: { register: (descriptor) => seen.push(descriptor) },
      runIfHome: (name, fn) => fn(),
      config: { intervals: {} },
      telemetry: { track: () => {}, trackError: () => {} },
      brain,
    });
    const registered = seen.find((descriptor) => descriptor.name === NOTE_MAINTENANCE_JOB);
    assert.ok(registered, 'memory-jobs.js registers note-maintenance');
    assert.equal(registered.placement, d.placement);
    assert.equal(registered.intervalMs, DAY_MS, 'daily — clampInterval()\'s 1-hour cap is why the raw literal is used');
    assert.equal(registered.startDelayMs, START_DELAY_MS);
    assert.equal(registered.pool, d.pool);
    assert.equal(registered.lane, d.lane);
    assert.equal(typeof registered.run, 'function');
  });

  it('consults the placement guard with its own job name and runs only when the guard runs it', async () => {
    fileRow({ body: 'a note to look at.' });
    const seen = [];
    const kv = new Map();
    await job({ deps: { kvStore: mapStore(kv), complete: false }, runIfHome: (name, fn) => { seen.push(name); return fn(); } }).run();
    assert.deepEqual(seen, ['note-maintenance'], 'the guard decides, and it is told which job');

    // A guard that refuses leaves nothing behind.
    const kv2 = new Map();
    const out = await job({ deps: { kvStore: mapStore(kv2), complete: false }, runIfHome: () => undefined }).run();
    assert.equal(out, undefined);
    assert.equal(kv2.size, 0, 'a refused placement writes nothing');
  });
});

describe('a run through the descriptor', () => {
  it('writes the run record under note-maintenance:last_run with counts only', async () => {
    const a = fileRow({ project: 'p-run', body: `body kept byte for byte. ${MARKER}` });
    const b = fileRow({ project: 'p-run', body: `body kept byte for byte. ${MARKER}` });
    const before = rows();
    const kv = new Map();
    const counter = { calls: 0 };

    const record = await job({
      deps: { kvStore: mapStore(kv), complete: noSame(counter), rank: async () => [] },
    }).run();

    assert.equal(typeof record.at, 'string');
    assert.equal(record.sets, 1, 'one set holds the two notes');
    assert.equal(record.notes, 2);
    // `budget_ms`, `complete`, `sets_done`, `sets_remaining`, `notes_done` and `notes_remaining`
    // are what makes a bounded run
    // readable: a record with `complete: false` and a non-zero `sets_remaining`/`notes_remaining` is a
    // slice, and `notes_done` is the progress it made inside the sets it did not finish.
    assert.deepEqual(Object.keys(record).sort(),
      ['at', 'budget_ms', 'complete', 'failed', 'notes', 'notes_done', 'notes_remaining', 'proposals',
        'rejected', 'sets', 'sets_done', 'sets_remaining', 'superseded'].sort());
    assert.deepEqual(Object.keys(record.superseded).sort(), ['contained', 'identical']);
    assert.deepEqual(Object.keys(record.failed).sort(), ['codes', 'count']);
    assert.equal(record.complete, true, 'the whole population fits in one budget here');
    assert.equal(record.sets_done, 1);
    assert.equal(record.sets_remaining, 0);
    assert.equal(record.superseded.identical, 1, 'the older of the two identical notes survives');
    assert.deepEqual(kv.get(LAST_RUN_KEY) && JSON.parse(kv.get(LAST_RUN_KEY)), record, 'the record is stored');
    assert.ok(kv.has(CHECKPOINT_KEY) && kv.has(PROPOSALS_KEY));

    const after = rows();
    assert.equal(after.length, before.length, 'no row is deleted');
    for (const row of after) {
      const twin = before.find((r) => r.id === row.id);
      assert.equal(row.object, twin.object, 'no body is rewritten');
      assert.equal(row.metadata_json, twin.metadata_json, 'no metadata is rewritten');
    }
    assert.equal(brain.getKnowledge(a).status === 'active' || brain.getKnowledge(b).status === 'active', true);
    const superseded = after.filter((r) => r.status === 'superseded');
    assert.equal(superseded.length, 1);
    assert.ok(after.some((r) => r.id === superseded[0].superseded_by && r.status === 'active'),
      'the survivor is an existing active note');

    // The proposals key and the run record hold ids and counts, never note text.
    assert.ok(!kv.get(PROPOSALS_KEY).includes(MARKER), 'the proposals key holds no note text');
    assert.ok(!JSON.stringify(record).includes(MARKER), 'the run record holds no note text');
    assert.ok(!kv.get(PROPOSALS_KEY).includes('body kept byte for byte'), 'no body reaches the proposals key');
  });

  it('an unchanged set makes no model call and no extra write on the second run', async () => {
    fileRow({ project: 'p-stable', body: 'a stable note.' });
    const kv = new Map();
    const writes = [];
    const counter = { calls: 0 };
    const store = mapStore(kv, writes);

    const first = await job({ deps: { kvStore: store, complete: noSame(counter), rank: async () => [] } }).run();
    assert.equal(first.skipped, undefined);
    assert.equal(first.superseded.identical, 0, 'the fixture holds one note, so nothing merges');

    const callsAfterFirst = counter.calls;
    const writesAfterFirst = writes.length;
    const second = await job({ deps: { kvStore: store, complete: noSame(counter), rank: async () => [] } }).run();

    assert.equal(counter.calls, callsAfterFirst, 'an unchanged set makes no model call');
    assert.equal(second.superseded.identical, 0);
    assert.equal(second.superseded.contained, 0);
    const extra = writes.slice(writesAfterFirst).filter((k) => k !== LAST_RUN_KEY && k !== CHECKPOINT_KEY);
    assert.deepEqual(extra, [], 'no set write and no proposals write on the unchanged run');
  });

  it('MEMDA_NOTE_MAINTENANCE=0 makes the run do nothing', async () => {
    fileRow({ project: 'p-off', body: 'a note that must not be touched.' });
    const previous = process.env.MEMDA_NOTE_MAINTENANCE;
    const kv = new Map();
    try {
      process.env.MEMDA_NOTE_MAINTENANCE = '0';
      const record = await job({ deps: { kvStore: mapStore(kv), complete: async () => { throw new Error('no model call'); } } }).run();
      assert.equal(record.skipped, 'flag_off');
      assert.equal(kv.size, 0, 'nothing is written');
      assert.equal(rows().filter((r) => r.status === 'active').length, 1, 'no note is superseded');
    } finally {
      if (previous === undefined) delete process.env.MEMDA_NOTE_MAINTENANCE;
      else process.env.MEMDA_NOTE_MAINTENANCE = previous;
    }
  });

  it('maintains canonical notes per exact scope, and never merges across scopes', async () => {
    const one = canonicalRow({ scope: { kind: 'global', id: 'owner' }, summary: `same summary. ${MARKER}` });
    const two = canonicalRow({ scope: { kind: 'global', id: 'owner' }, summary: `same summary. ${MARKER}` });
    const other = canonicalRow({ scope: { kind: 'session', id: 'S1' }, summary: `same summary. ${MARKER}` });
    const kv = new Map();

    const record = await job({ deps: { kvStore: mapStore(kv), complete: noSame({ calls: 0 }), rank: async () => [] } }).run();
    assert.equal(record.superseded.identical, 1, 'the two notes in ONE scope merge');

    const status = (id) => brain.getKnowledge(id).status;
    assert.equal(status(other), 'active', 'a note in another scope is never merged, even with identical text');
    const merged = [one, two].filter((id) => status(id) === 'superseded');
    const kept = [one, two].filter((id) => status(id) === 'active');
    assert.equal(merged.length, 1);
    assert.equal(kept.length, 1);
    assert.equal(brain.getKnowledge(merged[0]).superseded_by, kept[0], 'the merged note points at its survivor');
  });
});

describe('the model seam', () => {
  // The defect this fixes is that the DESCRIPTOR's run passed empty `deps`, so
  // `runNoteMaintenance` had neither a `complete` nor a `deps.complete` and the proposal step never
  // ran in production. The seam is now explicit in all three directions: an injected function wins, an
  // explicit `false` says "no model in this run", and a run that passes neither uses the job's own
  // `defaultComplete` — a missing argument is not a decision to stay silent.

  it('deps.complete === false is the explicit "no model in this run", and the record says so', async () => {
    fileRow({ project: 'p-nomodel', body: 'a note that needs no model call.' });
    const kv = new Map();
    const writes = [];
    const rank = async () => { rank.calls += 1; return []; };
    rank.calls = 0;

    const record = await job({ deps: { kvStore: mapStore(kv, writes), complete: false, rank } }).run();

    assert.equal(record.proposals_skipped, 'no_model');
    assert.equal(record.proposals, 0);
    assert.equal(rank.calls, 0, 'the proposal step does not even look for pairs');
    assert.equal(writes.includes(PROPOSALS_KEY), false, 'the proposals key is never written');
    assert.equal(kv.has(PROPOSALS_KEY), false);
    assert.equal(writes.includes(CHECKPOINT_KEY), true, 'the deterministic result stands, so the checkpoint advances');
    assert.equal(kv.get(LAST_RUN_KEY) && JSON.parse(kv.get(LAST_RUN_KEY)).proposals_skipped, 'no_model');
  });

  it('a seam that THROWS is counted as model_error, leaves the proposals key alone, and holds the checkpoint back', async () => {
    const a = fileRow({ project: 'p-throw', body: 'the survivor text.' });
    const b = fileRow({ project: 'p-throw', body: 'the survivor text.' });
    const c = fileRow({ project: 'p-throw', body: 'a different note entirely.' });
    const kept = JSON.stringify([{ set: 'file::claude-memory:p-earlier', a: 'x', b: 'y', at: '2026-11-01T00:00:00.000Z' }]);
    const kv = new Map();
    kv.set(PROPOSALS_KEY, kept);
    const writes = [];
    const store = mapStore(kv, writes);
    const counter = { calls: 0 };
    const boom = async () => { counter.calls += 1; throw new Error('the provider said no'); };
    const rank = async () => [{ id: c }];

    const record = await job({ deps: { kvStore: store, complete: boom, rank } }).run();

    assert.equal(record.superseded.identical, 1, 'the deterministic result is not lost');
    assert.equal(record.failed.count, 1);
    assert.equal(record.failed.codes.model_error, 1, 'the short code, never the error text');
    assert.equal(JSON.stringify(record).includes('the provider said no'), false, 'no error text reaches the record');
    assert.equal(kv.get(PROPOSALS_KEY), kept, 'the proposals key is left exactly as it was');
    assert.equal(writes.includes(PROPOSALS_KEY), false);
    assert.equal(writes.includes(CHECKPOINT_KEY), false, 'the checkpoint is not advanced');
    const superseded = rows().filter((row) => row.status !== 'active' && (row.id === a || row.id === b));
    assert.equal(superseded.length, 1, 'the one deterministic supersede still happened');

    const callsAfterFirst = counter.calls;
    await job({ deps: { kvStore: store, complete: boom, rank } }).run();
    assert.equal(counter.calls, callsAfterFirst + 1, 'the next run asks about the pairs nobody judged');
  });

  it('a seam that returns NOTHING is counted as model_empty, leaves the proposals key alone, and holds the checkpoint back', async () => {
    const a = fileRow({ project: 'p-empty', body: 'the first text here.' });
    const b = fileRow({ project: 'p-empty', body: 'the second text here.' });
    const kv = new Map();
    const writes = [];
    const rank = async () => [{ id: b }];
    const counter = { calls: 0 };
    const silent = async () => { counter.calls += 1; return ''; };

    const record = await job({ deps: { kvStore: mapStore(kv, writes), complete: silent, rank } }).run();

    assert.equal(counter.calls, 1, 'the pair WAS asked about');
    assert.equal(record.failed.codes.model_empty, 1);
    assert.equal(record.failed.count, 1);
    assert.equal(record.rejected, 1, 'the batch was asked about and no answer came');
    assert.equal(record.proposals, 0);
    assert.equal(kv.has(PROPOSALS_KEY), false, 'nothing is recorded from an unanswered call');
    assert.equal(writes.includes(CHECKPOINT_KEY), false, 'the checkpoint is not advanced');
    assert.ok(a && b, 'both fixture notes exist');
  });

  it('the DESCRIPTOR\'s own run reaches the real model seam and records a proposal (the production defect)', async () => {
    const a = fileRow({ project: 'p-default', body: 'the coffee is always black.' });
    const b = fileRow({ project: 'p-default', body: 'he always drinks coffee black.' });
    const kv = new Map();
    const calls = [];
    modelRoles.completeForRole = async (options) => {
      calls.push(options);
      return { content: JSON.stringify([{ pair: 1, same: true }]), model: 'stub-model' };
    };
    try {
      // No `complete` and no `deps.complete`: exactly how the scheduler calls this job in production.
      const record = await job({ deps: { kvStore: mapStore(kv), rank: async () => [{ id: b }] } }).run();

      assert.equal(calls.length, 1, 'the descriptor run reached the model through the job\'s own defaultComplete');
      assert.equal(calls[0].task, 'writing-profile', 'the role the job asks for');
      assert.ok(Array.isArray(calls[0].messages) && calls[0].messages.length > 0, 'a real prompt was sent');
      assert.equal(typeof calls[0].brain?.getModelDefault, 'function', 'the run passes the brain MODULE (its readers), not a raw sqlite handle');
      assert.equal(calls[0].brain?.prepare, undefined, 'the raw better-sqlite3 handle is not what the resolver receives');
      assert.equal(record.proposals, 1, 'the proposal is recorded');
      assert.equal(record.proposals_skipped, undefined, 'a run that asked is not a skipped run');
      const stored = JSON.parse(kv.get(PROPOSALS_KEY));
      assert.equal(stored.length, 1);
      // `file:<origin machine>:<source>:<source_project>` — the origin is whatever ingest stamped on
      // the row, so pin the binding half (the part one recall is bound to) and not the machine id.
      assert.match(stored[0].set, /^file:[^:]*:claude-memory:p-default$/);
      assert.deepEqual([stored[0].a, stored[0].b].sort(), [a, b].sort(), 'ids only');
      assert.equal(JSON.stringify(stored).includes('coffee'), false, 'no note text in the proposals key');
      assert.equal(brain.getKnowledge(a).status, 'active', 'nothing is superseded on the model\'s word');
      assert.equal(brain.getKnowledge(b).status, 'active');
    } finally {
      modelRoles.completeForRole = originalCompleteForRole;
    }
  });
});

describe('bin/note-merge-report.js: the read-only report', () => {
  const report = require('../bin/note-merge-report');

  it('prints both texts for a fixture brain file', () => {
    const a = fileRow({ project: 'p-report', body: 'first note text.' });
    const b = fileRow({ project: 'p-report', body: 'second note text.' });
    brain.setKv(PROPOSALS_KEY, JSON.stringify([
      { set: 'file::claude-memory:p-report', a, b, at: '2026-11-18T00:00:00.000Z' },
    ]));
    // The report opens the file read-only through bin/memory-usage-report.js's own opener.
    brain.getDb().pragma('wal_checkpoint(TRUNCATE)');

    let out = '';
    const code = report.main(['--brain', path.join(tmpDir, 'brain.db'), '--limit', '5'],
      { out: { write: (s) => { out += s; } }, err: { write: () => {} } });

    assert.equal(code, report.EXIT.ok);
    assert.ok(out.includes('# note-merge-report'));
    assert.ok(out.includes(a) && out.includes(b), 'both note ids are printed');
    assert.ok(out.includes('first note text.') && out.includes('second note text.'),
      'both texts are printed side by side for the owner to judge');
  });

  it('refuses a path that is the live brain, and needs --brain', () => {
    const { defaultLiveDataDir } = require('../lib/boot-preflight');
    const { BRAIN_DB_FILENAME } = require('../lib/live-data-role-guard');
    const livePath = path.join(defaultLiveDataDir(process.env), BRAIN_DB_FILENAME);

    assert.throws(() => report.assertNotLiveBrain(livePath), (err) => err.code === 'NOTE_MERGE_REPORT_LIVE_BRAIN');
    let refusedErr = '';
    const refused = report.main(['--brain', livePath],
      { out: { write: () => {} }, err: { write: (s) => { refusedErr += s; } } });
    assert.equal(refused, report.EXIT.refused);
    assert.ok(refusedErr.includes('live brain'));

    let usageErr = '';
    const usage = report.main([], { out: { write: () => {} }, err: { write: (s) => { usageErr += s; } } });
    assert.equal(usage, report.EXIT.usage, 'no --brain is a usage error, never an open of the live brain');
    assert.ok(usageErr.includes('--brain'), 'the usage line names --brain');
  });
});
