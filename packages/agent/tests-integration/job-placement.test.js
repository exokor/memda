'use strict';

// Producer placement.
//
//   Every scheduler.register() in agent.js declares a LITERAL placement
//   On a box, 'home' bodies never run and the jobs engine selects no derived job
//   An unknown role skips derived work with reason 'role_unknown'
//   Think still extracts a locally ingested pending memory on a box
//   The iMessage adapter is off on a box unless MEMDA_IMESSAGE_INGEST=1

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runIfHome, _resetPlacementCacheForTests } = require('../lib/derivation-home');
const { runDueJobs, NOT_DERIVATION_HOME } = require('../jobs/job-runner');
const { imessageIngestEnabled } = require('../adapters/imessage');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
// acorn ships in the CTM package (a sibling of this package). The module NAME stays a literal and
// only the lookup paths are computed -- the CTM project directory comes from the layout table, so no
// directory name is spelled here -- which is the same form tools/test-impact-graph.js uses.
const { projectDirs } = require('../../../tools/lib-repo-layout');
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const acornParser = require(require.resolve('acorn', {
  paths: [path.join(REPO_ROOT, projectDirs(REPO_ROOT).ctm), REPO_ROOT],
}));

// ---------------------------------------------------------------------------
// Structural — parse agent.js with a REAL parser and assert every
// scheduler.register({...}) object literal carries `placement: 'home' | 'any'`.
// ---------------------------------------------------------------------------

const AGENT_PATH = path.join(__dirname, '..', 'agent.js');
// The memory maintenance jobs (`memory-consolidation`, `note-maintenance`) register from
// memory/memory-jobs.js — agent.js::main is at its function-size ceiling — so the structural pins
// parse BOTH files. A pin that cannot see a job is not a pin.
const MEMORY_JOBS_PATH = path.join(__dirname, '..', 'memory', 'memory-jobs.js');

function loadAcorn() {
  return acornParser;
}

function parseWithFallback(acorn, source) {
  try {
    return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
  } catch {
    return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, allowReturnOutsideFunction: true });
  }
}

function collectRegistrations(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const child of node) collectRegistrations(child, out); return; }
  if (node.type === 'CallExpression'
      && node.callee
      && node.callee.type === 'MemberExpression'
      && node.callee.object
      && node.callee.object.name === 'scheduler'
      && node.callee.property
      && node.callee.property.name === 'register') {
    out.push(node);
  }
  for (const key of Object.keys(node)) {
    if (key === 'type') continue;
    collectRegistrations(node[key], out);
  }
}

function literalProperty(objectExpression, name) {
  for (const property of objectExpression.properties || []) {
    if (property.type !== 'Property' || property.computed) continue;
    const keyName = property.key.type === 'Identifier' ? property.key.name
      : (property.key.type === 'Literal' ? property.key.value : null);
    if (keyName === name) return property.value;
  }
  return null;
}

describe('every scheduler registration declares a literal placement', () => {
  const acorn = loadAcorn();
  const calls = [];
  for (const file of [AGENT_PATH, MEMORY_JOBS_PATH]) {
    collectRegistrations(parseWithFallback(acorn, fs.readFileSync(file, 'utf8')), calls);
  }

  test('the parser finds the production scheduler registrations', () => {
    assert.ok(calls.length >= 14, `expected the production scheduler descriptors, found ${calls.length}`);
  });

  test('each descriptor has placement: \'home\'|\'any\' and a static name', () => {
    for (const call of calls) {
      const descriptor = call.arguments[0];
      // A job may register through its DESCRIPTOR (`scheduler.register(require('./claim-loop')
      // .claimLoopJobDescriptor({…}))`) — its placement is then pinned by the descriptor's own test,
      // not readable here. Only the literal object registrations are checked here.
      if (!descriptor || descriptor.type !== 'ObjectExpression') continue;
      const nameNode = literalProperty(descriptor, 'name');
      assert.ok(nameNode && nameNode.type === 'Literal' && typeof nameNode.value === 'string',
        'every descriptor has a static string name');
      const placementNode = literalProperty(descriptor, 'placement');
      assert.ok(placementNode, `${nameNode.value}: missing placement`);
      assert.equal(placementNode.type, 'Literal', `${nameNode.value}: placement must be a literal`);
      assert.ok(placementNode.value === 'home' || placementNode.value === 'any',
        `${nameNode.value}: placement must be 'home' or 'any', got ${JSON.stringify(placementNode.value)}`);
    }
  });

  test('the three derived producers are the only home jobs', () => {
    const placements = new Map();
    for (const call of calls) {
      const descriptor = call.arguments[0];
      // The descriptor-call registrations (`claim-loop`) carry no literal placement here; their
      // placement is pinned by the descriptor's own test below.
      if (!descriptor || descriptor.type !== 'ObjectExpression') continue;
      placements.set(literalProperty(descriptor, 'name').value, literalProperty(descriptor, 'placement').value);
    }
    assert.equal(placements.get('memory-consolidation'), 'home');
    assert.equal(placements.get('reflect'), 'home');
    // `note-maintenance` is the THIRD home job. Reason: the machine rule — a file note can
    // be proved and recalled only on the machine whose native ingest wrote it
    // (memory/note-sets.js `originOf`; brain/knowledge-search.js:239-262 `_rowNativeEligible`,
    // :291-305 `_nativeFilterSql`), so a maintenance pass that supersedes a note must run at that
    // note's origin, exactly like the two derived producers above.
    assert.equal(placements.get('note-maintenance'), 'home');
    // `memory-judge` is the fourth home job. Reason: the note bodies come
    // from this node's local brain by id and the injection rows from this node's CTM, and two
    // nodes judging the same receipt would double-write the verdict ledger's primary key.
    assert.equal(placements.get('memory-judge'), 'home');
    for (const name of ['think', 'jobs', 'ingest', 'conversation-subscriber', 'backfill']) {
      assert.equal(placements.get(name), 'any', `${name} must run on every node`);
    }
    const home = [...placements.entries()].filter(([, placement]) => placement === 'home').map(([name]) => name).sort();
    // `writing-pairs-build` is the fifth home job — it writes shared `memda-writing` pair rows
    // from every node's rows otherwise, the same rule as the four above. It is
    // WORKER-ROUTED, so the literal block sits in memory/memory-jobs.js::registerMemoryJobs.
    assert.deepEqual(home, ['memory-consolidation', 'memory-judge', 'note-maintenance', 'reflect', 'writing-pairs-build']);
  });
});

// ---------------------------------------------------------------------------
// The jobs engine's selection point.
// ---------------------------------------------------------------------------

function makeJob(overrides = {}) {
  return {
    id: overrides.id || 'job-1',
    name: overrides.name || 'job',
    action_kind: 'builtin',
    action_ref: 'noop',
    enabled: 1,
    trigger_kind: 'interval',
    trigger_spec: 'every 1h',
    next_run_at_ms: 0,
    consecutive_failures: 0,
    ...overrides,
  };
}

const okExecutors = {
  builtin: async () => ({ resultText: 'ok' }),
  skill: async () => ({ resultText: 'ok' }),
  prompt: async () => ({ resultText: 'ok' }),
};

/** Minimal in-memory `jobs`/`job_runs` seam — exactly the methods runDueJobs calls. */
function makeBrain(jobs) {
  const runs = new Map();
  let seq = 0;
  return {
    jobs,
    listJobs: () => jobs,
    startRun: (jobId) => { const run = { id: `run-${++seq}`, job_id: jobId }; runs.set(run.id, run); return run; },
    finishRun: (runId, patch) => ({ run: { ...runs.get(runId), ...patch }, job: jobs.find((j) => j.id === runs.get(runId).job_id) }),
    addInboxItem: () => ({ item: { id: 'inbox-1' } }),
    pruneRuns: () => 0,
    listSurvivingRunIds: () => [],
    expireApprovals: () => 0,
    getConnection: () => ({ state: 'ok' }),
  };
}

const BOX = { home: false, role: 'box', reason: 'box' };
const MEMBER = { home: false, role: 'member', reason: 'member' };
const UNKNOWN = { home: false, role: null, reason: 'role_unknown' };
const HOME = { home: true, role: 'hub', reason: 'not_box' };

describe('runDueJobs placement gate', () => {
  test('on a box, skill and prompt jobs are skipped (reason not_derivation_home) while builtin still runs', async () => {
    const brain = makeBrain([
      makeJob({ id: 'skill-1', name: 'model-trainer', action_kind: 'skill' }),
      makeJob({ id: 'prompt-1', name: 'Decision Log', action_kind: 'prompt' }),
      makeJob({ id: 'builtin-1', name: 'Slack inbound', action_kind: 'builtin' }),
    ]);
    const result = await runDueJobs({ now: () => 1000, brain, executors: okExecutors, placement: BOX });

    const derived = result.decisions.filter((d) => d.reason === NOT_DERIVATION_HOME);
    assert.deepEqual(derived.map((d) => d.name), ['model-trainer', 'Decision Log']);
    assert.equal(derived[0].decision, 'skip');
    assert.equal(derived[0].details.action_kind, 'skill');

    const ran = result.decisions.filter((d) => d.status === 'succeeded');
    assert.deepEqual(ran.map((d) => d.name), ['Slack inbound']);
    assert.equal(result.ran, 1);
  });

  test('an unknown role skips derived jobs the same way (never guess)', async () => {
    const brain = makeBrain([makeJob({ id: 'skill-1', name: 'model-trainer', action_kind: 'skill' })]);
    const result = await runDueJobs({ now: () => 1000, brain, executors: okExecutors, placement: UNKNOWN });
    assert.equal(result.ran, 0);
    assert.equal(result.decisions[0].reason, NOT_DERIVATION_HOME);
    assert.equal(result.decisions[0].details.placement, 'role_unknown');
  });

  test('on the home the derived jobs are selected normally', async () => {
    const brain = makeBrain([makeJob({ id: 'skill-1', name: 'model-trainer', action_kind: 'skill' })]);
    const result = await runDueJobs({ now: () => 1000, brain, executors: okExecutors, placement: HOME });
    assert.equal(result.ran, 1);
    assert.equal(result.decisions[0].status, 'succeeded');
  });
});

// ---------------------------------------------------------------------------
// A job's
// PLACEMENT is declared by the job (jobs.placement), from where its input lives. The gate is
// evaluated at the same selection point as the legacy action_kind inference.
//   A `placement: 'host'` row runs on a NON-home node (its own connection gate decides)
//   A `placement: 'home'` row skipped off the derivation home writes exactly ONE job_runs
//          row (status 'skipped') + one log line per reason change, and none on a repeat tick
//   A `placement IS NULL` row keeps today's rule exactly (silent skip, no run row)
// ---------------------------------------------------------------------------

describe('the declared-placement gate', () => {
  /** `makeBrain` + the run rows and log lines the tick produced, captured for assertion. */
  function makeGateBrain(jobs) {
    const base = makeBrain(jobs);
    const runs = [];
    const startRun = (jobId) => {
      const run = { id: `run-${runs.length + 1}`, job_id: jobId, status: 'running' };
      runs.push(run);
      return run;
    };
    const finishRun = (runId, patch) => {
      const run = runs.find((r) => r.id === runId);
      // The stored row's own column names, as job-store's finishRun writes them.
      Object.assign(run, {
        status: patch.status,
        error_class: patch.errorClass == null ? null : String(patch.errorClass),
        result_text: patch.resultText == null ? null : String(patch.resultText),
      });
      const job = jobs.find((j) => j.id === run.job_id);
      // job-store's finishRun answers the refreshed job row, which is what `listJobs` would
      // report on the NEXT tick — the skip memo the runner reads back.
      if (job) job.last_run = { ...run };
      return { run, job };
    };
    return { io: { ...base, startRun, finishRun }, runs };
  }

  function captureLog() {
    const lines = [];
    const original = console.log;
    console.log = (...args) => { lines.push(args.join(' ')); };
    return { lines, restore: () => { console.log = original; } };
  }

  test('a placement:host row runs on a non-home node (gmail usable here)', async () => {
    const brain = makeBrain([
      makeJob({
        id: 'gws-1', name: 'Google Workspace sync', action_kind: 'skill', action_ref: 'gws-workspace',
        placement: 'host', requires_connection: 'gmail',
      }),
    ]);
    const result = await runDueJobs({ now: () => 1000, brain, executors: okExecutors, placement: BOX });

    assert.equal(result.ran, 1, 'the input (the Google credential) is here, so the job runs here');
    assert.equal(result.decisions[0].decision, 'run');
    assert.equal(result.decisions[0].status, 'succeeded');
  });

  test('placement:host is not a bypass — the row\'s own connection gate still decides', async () => {
    const jobs = [makeJob({
      id: 'gws-1', name: 'Google Workspace sync', action_kind: 'skill', action_ref: 'gws-workspace',
      placement: 'host', requires_connection: 'gmail',
    })];
    const brain = makeBrain(jobs);
    brain.getConnection = () => ({ state: 'reconnect_required' });
    const result = await runDueJobs({ now: () => 1000, brain, executors: okExecutors, placement: BOX });

    assert.equal(result.ran, 0);
    assert.equal(result.decisions[0].reason, 'connection_reconnect_required');
  });

  test('a placement:home row skipped off the derivation home writes ONE run row + one log line', async () => {
    const jobs = [makeJob({ id: 'home-1', name: 'Derived digest', action_kind: 'skill', placement: 'home' })];
    const { io, runs } = makeGateBrain(jobs);
    const log = captureLog();
    let first;
    let second;
    try {
      first = await runDueJobs({ now: () => 1000, brain: io, executors: okExecutors, placement: BOX });
      second = await runDueJobs({ now: () => 2000, brain: io, executors: okExecutors, placement: BOX });
    } finally {
      log.restore();
    }

    assert.equal(first.ran, 0);
    assert.equal(first.decisions[0].decision, 'skip');
    assert.equal(first.decisions[0].reason, 'box', 'the placement reason IS the skip reason');
    assert.deepEqual(first.decisions[0].details, { declared: 'home' });
    assert.deepEqual(runs.map((r) => ({ status: r.status, error_class: r.error_class })), [
      { status: 'skipped', error_class: 'box' },
    ], 'exactly one skipped run row');
    assert.deepEqual(log.lines, ['[memda] Job skipped: Derived digest (box)']);

    // The repeat tick: same reason, so nothing is written and nothing is logged.
    assert.equal(second.decisions[0].reason, 'box');
    assert.equal(runs.length, 1, 'a repeated tick with the same reason writes nothing');
    assert.equal(log.lines.length, 1, 'and logs nothing');
  });

  test('a reason CHANGE writes the next row (the memo is per reason, not per job)', async () => {
    const jobs = [makeJob({ id: 'home-1', name: 'Derived digest', action_kind: 'skill', placement: 'home' })];
    const { io, runs } = makeGateBrain(jobs);

    await runDueJobs({ now: () => 1000, brain: io, executors: okExecutors, placement: BOX });
    // Same job, a different non-home reason (the node's role moved).
    await runDueJobs({ now: () => 2000, brain: io, executors: okExecutors, placement: MEMBER });

    assert.deepEqual(runs.map((r) => r.error_class), ['box', 'member']);
  });

  test('a placement-IS-NULL derived row keeps today\'s silent skip (no run row, no log)', async () => {
    const jobs = [makeJob({ id: 'legacy-1', name: 'model-trainer', action_kind: 'skill' })];
    const { io, runs } = makeGateBrain(jobs);
    const log = captureLog();
    let result;
    try {
      result = await runDueJobs({ now: () => 1000, brain: io, executors: okExecutors, placement: BOX });
    } finally {
      log.restore();
    }

    assert.equal(result.ran, 0);
    assert.equal(result.decisions[0].reason, NOT_DERIVATION_HOME);
    assert.deepEqual(runs, [], 'the legacy inference is not observable — unchanged by this change');
    assert.deepEqual(log.lines, []);
  });

  test('a stored value outside the placement vocabulary is not a declaration', async () => {
    const brain = makeBrain([
      makeJob({ id: 'junk-1', name: 'model-trainer', action_kind: 'skill', placement: 'anywhere' }),
    ]);
    const result = await runDueJobs({ now: () => 1000, brain, executors: okExecutors, placement: BOX });

    assert.equal(result.ran, 0, 'garbage must not silently switch the legacy gate off');
    assert.equal(result.decisions[0].reason, NOT_DERIVATION_HOME);
  });

  test('the no-declaration shape is what starved the sync — the declaration is the whole fix', async () => {
    // The live defect: with no declaration the row is a `skill` row, so the
    // action_kind inference skips it off the derivation home and its Gmail credential — which
    // lives HERE — is never used. Same row, same node, declaration added.
    const undeclared = makeBrain([makeJob({
      id: 'gws-1', name: 'Google Workspace sync', action_kind: 'skill', action_ref: 'gws-workspace',
      requires_connection: 'gmail',
    })]);
    const before = await runDueJobs({ now: () => 1000, brain: undeclared, executors: okExecutors, placement: MEMBER });
    assert.equal(before.ran, 0);
    assert.equal(before.decisions[0].reason, NOT_DERIVATION_HOME, 'the old skill-row inference skips it silently');

    const declared = makeBrain([makeJob({
      id: 'gws-1', name: 'Google Workspace sync', action_kind: 'skill', action_ref: 'gws-workspace',
      requires_connection: 'gmail', placement: 'host',
    })]);
    const after = await runDueJobs({ now: () => 1000, brain: declared, executors: okExecutors, placement: MEMBER });
    assert.equal(after.ran, 1);
    assert.equal(after.decisions[0].status, 'succeeded');
  });

  test('a placement:home row on the home is selected normally', async () => {
    const brain = makeBrain([makeJob({ id: 'home-1', name: 'Derived digest', action_kind: 'prompt', placement: 'home' })]);
    const result = await runDueJobs({ now: () => 1000, brain, executors: okExecutors, placement: HOME });

    assert.equal(result.ran, 1);
    assert.equal(result.decisions[0].status, 'succeeded');
  });
});

// ---------------------------------------------------------------------------
// The voice-feedback job's declared locality.
//
// `placement` is the job's OWN declaration of where its input lives. This job reads the LOCAL CTM
// transcript store (memory/voice-feedback.js opens this machine's task-manager.db), and every node
// has its own — so it declares 'host' and runs on every node. The rows it writes are shared
// `memories` rows, and what keeps two nodes from doubling them is `source_id`: sha256 of the rule
// TEXT (voice-feedback.js `voiceRuleSourceId`) behind brain/memories.js's INSERT OR IGNORE.
// ---------------------------------------------------------------------------

describe('the voice-feedback job declares its input locality', () => {
  const writingPairs = require('../memory/writing-pairs');
  const voiceFeedback = require('../memory/voice-feedback');

  test('the descriptor is placement host and is not wrapped by runIfHome', async () => {
    const homeCalls = [];
    const seen = [];
    const descriptor = writingPairs.voiceFeedbackJobDescriptor({
      runIfHome: (...args) => { homeCalls.push(args); return 'home-gated'; },
      deps: { runVoiceFeedback: async (args) => { seen.push(args); return { ran: true }; } },
      log: { log: () => {}, error: () => {} },
    });

    assert.equal(descriptor.name, 'voice-feedback');
    assert.equal(descriptor.placement, 'host', 'the local CTM store is the input, and every node has one');
    assert.deepEqual(await descriptor.run(), { ran: true });
    assert.deepEqual(homeCalls, [], 'a host job is never gated by the derivation home');
    assert.equal(seen.length, 1, 'the job body ran exactly once');
  });

  test('voice-freshness stays placement home (its input IS the shared brain)', () => {
    const freshness = writingPairs.voiceFreshnessJobDescriptor({ runIfHome: () => null });
    assert.equal(freshness.placement, 'home');
  });

  // -------------------------------------------------------------------------
  // The daily
  // `claim-loop` registers through its DESCRIPTOR, not a literal `scheduler.register({…})` block, so
  // The parser above cannot read its placement — this pin does. Claims are shared state, proved
  // once for the fleet, so the job runs only on the derivation home.
  // -------------------------------------------------------------------------
  test('claim-loop stays placement home (the claims are shared state)', () => {
    const descriptor = require('../memory/claim-loop').claimLoopJobDescriptor({ runIfHome: () => null });
    assert.equal(descriptor.name, 'claim-loop');
    assert.equal(descriptor.placement, 'home');
  });

  // Pins the OLD rule rows' source_id dedupe, which is what runs on the MEMDA_WRITING_RULES=0 rollback
  // path. With the note store on, the same words are one note by the note's own key
  // (tests-integration/writing-rules-delivery.test.js).
  test('flag off: the same rule learned on two nodes is ONE row (source_id dedupe)', async () => {
    const savedRulesFlag = process.env.MEMDA_WRITING_RULES;
    process.env.MEMDA_WRITING_RULES = '0';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-vf-two-nodes-'));
    const brain = require('../brain');
    brain.closeDb();
    cloneDb(dir, { brainModule: brain });
    try {
      const draft = 'Hi team,\n\nWe will permanently retire the old intake form next month and point '
        + 'everyone at the new one.\n\nThanks.';
      const feedback = 'please avoid the word "permanently" — say we retire it instead.';
      const extracted = {
        rules: [{ text: 'Do not use "permanently".', avoid: ['permanently'], evidence_quote: 'avoid the word "permanently"' }],
        rewrites: [],
        llm_error: false,
      };
      // Two exchanges from two different machines: different session ids, same owner feedback.
      const exchange = (sessionId, itemId) => ({
        session_id: sessionId, feedback_item_id: itemId, surface: 'email', draft_text: draft, feedback_text: feedback,
      });
      const ruleRows = () => brain.getDb().prepare(
        "SELECT id FROM memories WHERE source = 'memda-writing' AND memory_type = 'writing_rule'",
      ).all();

      const first = await voiceFeedback.storeFeedback(brain.getDb(), exchange('node-a-session', 11), extracted, {});
      assert.equal(first.rules, 1, 'node A writes the rule');
      await voiceFeedback.storeFeedback(brain.getDb(), exchange('node-b-session', 21), extracted, {});

      assert.equal(ruleRows().length, 1, 'node B\'s identical rule IS node A\'s row, not a second one');
    } finally {
      if (savedRulesFlag === undefined) delete process.env.MEMDA_WRITING_RULES;
      else process.env.MEMDA_WRITING_RULES = savedRulesFlag;
      brain.closeDb();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// The registration wrapper.
// ---------------------------------------------------------------------------

describe('runIfHome', () => {
  beforeEach(() => _resetPlacementCacheForTests());

  test('a box returns the skip shape without calling the body', async () => {
    let calls = 0;
    const box = await runIfHome('reflect', () => { calls += 1; }, {
      fetchStatus: async () => ({ role: 'box' }),
    });
    assert.equal(calls, 0);
    // placementSkip now
    // states `transient` explicitly — a resolved-but-not-home role is NOT transient.
    assert.deepEqual(box, { skipped: true, reason: 'box', job: 'reflect', transient: false });
  });

  test('role unreachable returns skipped: role_unknown', async () => {
    let calls = 0;
    const unknown = await runIfHome('memory-consolidation', () => { calls += 1; }, {
      fetchStatus: async () => null,
    });
    assert.equal(calls, 0);
    // Only an unreadable role is transient — it is worth retrying in 10 min.
    assert.deepEqual(unknown, { skipped: true, reason: 'role_unknown', job: 'memory-consolidation', transient: true });
  });
});

// ---------------------------------------------------------------------------
// Think on a box still extracts locally ingested pending memories.
// (The ingest.runOnce case opens a real brain, so
// tools/tier-placement-lint.js classifies this file integration — see the report.)
// ---------------------------------------------------------------------------

describe('think on a box', () => {
  let tmpDir;
  let brain;
  let think;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-think-placement-'));
    brain = require('../brain');
    brain.closeDb();
    cloneDb(tmpDir, { brainModule: brain });
    brain.setOwner('name', 'TestOwner');
    // The projection top-up only runs once the subscriber has bootstrapped.
    const { readSubscriberState, STATE_KEY } = require('../memory/conversation-subscriber');
    brain.setKv(STATE_KEY, JSON.stringify({ ...readSubscriberState(brain), extract_from_ms: 10_000 }));
    think = require('../loops/think');
  });

  after(() => {
    brain.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('extracts a locally ingested pending memory but calls neither learnEntitiesFromText nor listUnextractedProjection', async () => {
    const memory = brain.insertMemory({
      source: 'memda-chat',
      memory_type: 'observation',
      content: 'a locally ingested pending memory that is long enough to be entity-scanned',
      timestamp: '2026-03-22T10:00:00Z',
    });

    const extracted = [];
    const learned = [];
    const projections = [];
    const result = await think.runOnce({
      placement: BOX,
      extractFn: async (memories) => {
        extracted.push(...memories.map((m) => m.id));
        return memories.map((m) => ({
          category: 'technical', subject: 'TestOwner', predicate: 'discussed', object: `about ${m.id}`,
          confidence: 0.8, source_memory_ids: [m.id],
        }));
      },
      learnEntitiesFromText: (...args) => learned.push(args),
      listUnextractedProjection: (...args) => { projections.push(args); return []; },
    });

    assert.deepEqual(extracted, [memory.id], 'locally ingested pending memories are still extracted on a box');
    assert.equal(result.memoriesProcessed, 1);
    assert.deepEqual(learned, [], 'entity learning is the derivation home\'s step');
    assert.deepEqual(projections, [], 'projection top-up is the derivation home\'s step');
  });

  test('on the home both derived steps run', async () => {
    const memory = brain.insertMemory({
      source: 'memda-chat',
      memory_type: 'observation',
      content: 'another locally ingested pending memory that is long enough to be entity-scanned',
      timestamp: '2026-03-22T11:00:00Z',
    });

    const learned = [];
    let projectionCalls = 0;
    await think.runOnce({
      placement: HOME,
      extractFn: async (memories) => memories.map((m) => ({
        category: 'technical', subject: 'TestOwner', predicate: 'discussed', object: `about ${m.id}`,
        confidence: 0.8, source_memory_ids: [m.id],
      })),
      learnEntitiesFromText: (text) => learned.push(text),
      listUnextractedProjection: () => { projectionCalls += 1; return []; },
    });

    assert.equal(learned.length >= 1, true, 'entity learning runs on the home');
    assert.equal(projectionCalls, 1, 'the projection top-up is attempted on the home');
    assert.ok(memory.id);
  });
});

// ---------------------------------------------------------------------------
// The iMessage adapter's activity rule.
// ---------------------------------------------------------------------------

describe('iMessage placement', () => {
  const ENV_VAR = 'MEMDA_IMESSAGE_INGEST';
  let previous;

  before(() => { previous = process.env[ENV_VAR]; });
  after(() => {
    if (previous === undefined) delete process.env[ENV_VAR];
    else process.env[ENV_VAR] = previous;
  });
  beforeEach(() => { delete process.env[ENV_VAR]; });

  test('a box does not ingest iMessage; the hub and an unknown role do', () => {
    assert.equal(imessageIngestEnabled(BOX), false);
    assert.equal(imessageIngestEnabled(HOME), true);
    assert.equal(imessageIngestEnabled(UNKNOWN), true, 'an unreadable role keeps today\'s behaviour');
  });

  test('MEMDA_IMESSAGE_INGEST=1 opts a box back in', () => {
    process.env[ENV_VAR] = '1';
    assert.equal(imessageIngestEnabled(BOX), true);
    process.env[ENV_VAR] = '0';
    assert.equal(imessageIngestEnabled(BOX), false);
  });

  test('ingest.runOnce drops the imessage adapter on a box unless the flag is set', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ingest-placement-'));
    const ingestBrain = require('../brain');
    ingestBrain.closeDb();
    cloneDb(tmpDir, { brainModule: ingestBrain });
    try {
      const ingest = require('../loops/ingest');
      const polled = [];
      const adapters = [
        { name: 'imessage', poll: async () => { polled.push('imessage'); return []; } },
        { name: 'ctm', poll: async () => { polled.push('ctm'); return []; } },
      ];

      await ingest.runOnce(adapters, { placement: BOX });
      assert.deepEqual(polled, ['ctm'], 'the box does not poll iMessage');

      polled.length = 0;
      process.env[ENV_VAR] = '1';
      await ingest.runOnce(adapters, { placement: BOX });
      assert.deepEqual(polled.sort(), ['ctm', 'imessage'], 'the opt-in flag restores iMessage ingest');
    } finally {
      ingestBrain.closeDb();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// Keep the process-wide placement memo from leaking between files/tests in this file.
test.after(() => _resetPlacementCacheForTests());
