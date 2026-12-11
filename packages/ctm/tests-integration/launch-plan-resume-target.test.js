'use strict';

// @test-inputs: ../lib/server-api-model-bridge-wiring.js
// The launch-plan worker's codex resume branch must classify the resume
// target at the boundary via lib/session-history.js's locateCodexRollout(), instead of collapsing
// "not a Codex thread at all" (observed live: the client sent the CTM tab uuid) into the same
// retryable 'launch_rollout_index_pending' toast used for "state DB temporarily unreadable" --
// which also scheduled a full ~/.codex/sessions tree walk on every click.
//
// DI note: prepareLaunchPlan forwards `spec.locateCodexRolloutOpts` (test-only, spread into the
// opts object passed to locateCodexRollout) the same way it already accepts `spec.probeMcpGateway`
// / `spec.probeMemdaMcp` as direct DI fields on the spec -- see tests-integration/
// codex-launch-mcp-gate.test.js for the existing convention this follows.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const launchPlanWorker = require('../lib/launch-plan-worker');
const { codexLeadPrefixArgs } = require('../tests/helpers/launch-plan-argv-matrix');
const sessionHistory = require('../lib/session-history');
const launchModelOverride = require('../lib/launch-model-override');
const trustedRepos = require('../lib/trusted-repos');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-launch-plan-resume-target-'));
}

// See tests-integration/codex-launch-mcp-gate.test.js's makeFakeCodexBinary comment: an
// explicit executable PATH (containing '/') takes the direct fs.accessSync branch in
// resolvePublishedCliCommand, so this never touches the real agent-cli-cache or a real codex
// binary on the host running this suite.
function makeFakeCodexBinary(dir) {
  const binPath = path.join(dir, 'codex');
  fs.writeFileSync(binPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return binPath;
}

function makeStateDb(homeDir) {
  fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
  const db = new Database(path.join(homeDir, '.codex', 'state_5.sqlite'));
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT)');
  return db;
}

function writeRollout(tmpDir, threadId, cwd = tmpDir) {
  const filePath = path.join(tmpDir, `rollout-2026-05-01T00-00-00-${threadId}.jsonl`);
  const rows = [
    { type: 'session_meta', timestamp: '2026-05-01T00:00:00.000Z', payload: { id: threadId, cwd, timestamp: '2026-05-01T00:00:00.000Z' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] } },
  ];
  fs.writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return filePath;
}

function baseSpec(dir, extra = {}) {
  return {
    cmd: makeFakeCodexBinary(dir),
    cwd: dir,
    homeDir: dir,
    env: { HOME: dir },
    skipProjectConfig: true,
    skipSkillRepair: true,
    codexTransportGuard: false,
    probeMcpGateway: async () => true,
    probeMemdaMcp: async () => true,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// (i): resume target is the CTM tab uuid itself -> launch_resume_target_is_tab
// ---------------------------------------------------------------------------
test('(i): resume target equals the CTM tab id, unknown to the state DB -> launch_resume_target_is_tab, deterministic', async () => {
  const dir = makeTempDir();
  try {
    const tabId = '5e55111d-5e55-7311-8aff-93e3f0473052';
    makeStateDb(dir).close(); // real, empty threads table -- the id is genuinely unknown
    const plan = await launchPlanWorker.prepareLaunchPlan(baseSpec(dir, {
      args: ['resume', tabId],
      sessionId: tabId,
    }));
    assert.equal(plan.blockReason.code, 'launch_resume_target_is_tab');
    assert.equal(plan.blockReason.deterministic, true);
    assert.equal(plan.blockReason.resumeId, tabId);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// (ii): resume target is some other random, unknown uuid -> launch_resume_target_unknown
// ---------------------------------------------------------------------------
test('(ii): resume target is a random unknown uuid (not the tab id) -> launch_resume_target_unknown, deterministic', async () => {
  const dir = makeTempDir();
  try {
    const tabId = '5e55111d-5e55-7311-8aff-93e3f0473052';
    const randomId = '5e55b3ca-5e55-4edb-8224-c268269c69b7';
    makeStateDb(dir).close();
    const plan = await launchPlanWorker.prepareLaunchPlan(baseSpec(dir, {
      args: ['resume', randomId],
      sessionId: tabId,
    }));
    assert.equal(plan.blockReason.code, 'launch_resume_target_unknown');
    assert.equal(plan.blockReason.deterministic, true);
    assert.equal(plan.blockReason.resumeId, randomId);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// (iii): state DB unreadable -> launch_rollout_index_pending, NOT deterministic (transient)
// ---------------------------------------------------------------------------
test('(iii): state DB open throws -> launch_rollout_index_pending, deterministic:false (transient, retryable)', async () => {
  const dir = makeTempDir();
  try {
    const threadId = '5e55111d-5e55-7311-8aff-93e3f0473052';
    const thrown = Object.assign(new Error('cannot open'), { code: 'SQLITE_CANTOPEN' });
    const plan = await launchPlanWorker.prepareLaunchPlan(baseSpec(dir, {
      args: ['resume', threadId],
      sessionId: 'some-other-tab-id',
      locateCodexRolloutOpts: { openStateDb: () => { throw thrown; } },
    }));
    assert.equal(plan.blockReason.code, 'launch_rollout_index_pending');
    assert.equal(plan.blockReason.deterministic, false);
    assert.equal(plan.blockReason.resumeId, threadId);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// (iv): thread row exists, rollout file is gone -> missing_codex_rollout (existing code)
// ---------------------------------------------------------------------------
test('(iv): thread row present but rollout file missing from disk -> missing_codex_rollout, deterministic', async () => {
  const dir = makeTempDir();
  try {
    const threadId = '5e55111d-5e55-7311-8aff-93e3f0473052';
    const db = makeStateDb(dir);
    db.prepare('INSERT INTO threads (id, rollout_path) VALUES (?, ?)').run(threadId, path.join(dir, 'gone.jsonl'));
    db.close();
    const plan = await launchPlanWorker.prepareLaunchPlan(baseSpec(dir, {
      args: ['resume', threadId],
      sessionId: 'some-other-tab-id',
    }));
    assert.equal(plan.blockReason.code, 'missing_codex_rollout');
    assert.equal(plan.blockReason.deterministic, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Launch-plan-worker-level proof that trash fields flow end to
// end through prepareLaunchPlan -- not just through withTrashLocation in isolation (see the
// unit coverage in tests-integration/resume-preflight.test.js's "withTrashLocation" describe
// block). This extends the thread-row-present, rollout-file-missing case with a REAL
// trash fixture (lib/session-transcript-trash.js's trashSessionArtifacts, the same function
// DELETE /api/session calls) plus spec.transcriptTrashRoot and spec.launchMetadata.
// localTranscriptLedger, and asserts prepareLaunchPlan's async _applyTrashLocationForRemoved
// helper found it and stamped trashPath/originalPath onto resume.preflight, and rebuilt
// blockReason.message with the trash sentence.
// ---------------------------------------------------------------------------
test('missing_codex_rollout + a real trash hit -> resume.preflight gains trashPath/originalPath, blockReason.message says CTM kept a copy (never a manual move)', async () => {
  const dir = makeTempDir();
  try {
    const { trashSessionArtifacts } = require('../lib/session-transcript-trash');
    const threadId = '5e553477-5e55-7546-8633-44c950f3c82f';
    const sessionsRoot = path.join(dir, 'sessions');
    fs.mkdirSync(sessionsRoot, { recursive: true });
    const rolloutPath = writeRollout(sessionsRoot, threadId, dir);

    const trashRoot = path.join(dir, 'trash');
    const trashResult = await trashSessionArtifacts({
      paths: [rolloutPath],
      roots: [sessionsRoot],
      reason: 'delete-session',
      ctmSessionId: threadId,
      isPrimary: true,
      trashRoot,
      now: () => new Date('2026-09-16T04:11:00.000Z'),
    });
    assert.equal(trashResult.trashed, 1, 'fixture setup: the rollout must actually be trashed');
    assert.equal(fs.existsSync(rolloutPath), false, 'fixture setup: rollout must be gone from its original path');

    const db = makeStateDb(dir);
    db.prepare('INSERT INTO threads (id, rollout_path) VALUES (?, ?)').run(threadId, rolloutPath);
    db.close();

    const plan = await launchPlanWorker.prepareLaunchPlan(baseSpec(dir, {
      args: ['resume', threadId],
      sessionId: 'some-other-tab-id',
      transcriptTrashRoot: trashRoot,
      launchMetadata: { localTranscriptLedger: { size: 4096, mtimeMs: Date.parse('2026-09-13T00:00:00.000Z') } },
    }));

    assert.equal(plan.blockReason.code, 'missing_codex_rollout');
    assert.equal(plan.blockReason.deterministic, true);
    // blockReason itself only carries code/message/deterministic/resumeId (see
    // lib/launch-plan-worker.js's blockReason construction) -- the trash sentence rides in the
    // rebuilt message, and the structured trashPath/originalPath fields live on
    // resume.preflight (the full resumePreflight object withTrashLocation returned).
    // The sentence says CTM can put it back, never "move it back".
    assert.match(plan.blockReason.message, /CTM kept a copy and can put it back\./);
    assert.doesNotMatch(plan.blockReason.message, /move it back|Retry will work/);
    assert.equal(plan.resume.preflight.localHistory, 'removed');
    assert.equal(plan.resume.preflight.trashPath, trashResult.entries[0].trashPath);
    assert.equal(plan.resume.preflight.originalPath, rolloutPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// (v): row present, file present and matches -> no block, argv unchanged from pre-change
// code (computed by running this exact spec through the UNMODIFIED worker in the red run).
// ---------------------------------------------------------------------------
test('(v): thread row + matching rollout file present -> no blockReason, args match the pre-change build', async () => {
  const dir = makeTempDir();
  try {
    const threadId = '5e55111d-5e55-7311-8aff-93e3f0473052';
    const rolloutPath = writeRollout(dir, threadId, dir);
    const db = makeStateDb(dir);
    db.prepare('INSERT INTO threads (id, rollout_path, cwd) VALUES (?, ?, ?)').run(threadId, rolloutPath, dir);
    db.close();
    const plan = await launchPlanWorker.prepareLaunchPlan(baseSpec(dir, {
      args: ['resume', threadId],
      sessionId: 'some-other-tab-id',
    }));
    assert.equal(plan.blockReason, null);
    // Verified against the UNMODIFIED lib/launch-plan-worker.js run against this exact
    // spec, per the red-first instruction for (v): the resume argv itself is
    // untouched by this change, only the block-decision path is -- the pre-change run produced
    // ['-c', 'projects.<resolved-cwd-json>.trust_level="trusted"', 'resume', threadId]
    // (codexProjectTrustConfigArg in lib/codex-launch-health.js, a pure function of `dir`). The
    // lead prefixes every Codex lead launch since then gained (the direct-only tool pair, the
    // codex_tui exclusion, the update-check pair, the 250k cap, and the ctm-chrome mount)
    // are computed by tests/helpers/launch-plan-argv-matrix.js#codexLeadPrefixArgs -- host-specific
    // paths, never literals -- and the resume suffix is still untouched.
    assert.deepEqual(plan.args, [...codexLeadPrefixArgs(dir, 'some-other-tab-id'), 'resume', threadId]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// meta-test -- volume + concurrency
// ---------------------------------------------------------------------------
const { locateCodexRollout } = require('../lib/session-history');

test('meta: 1000 random uuids + 200 malformed strings against a 50-thread state DB -> zero state_db_unavailable', () => {
  const dir = makeTempDir();
  try {
    const db = makeStateDb(dir);
    const knownIds = [];
    for (let i = 0; i < 50; i++) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      knownIds.push(id);
      db.prepare('INSERT INTO threads (id, rollout_path) VALUES (?, ?)').run(id, '');
    }
    db.close();

    const targets = [];
    for (let i = 0; i < 1000; i++) {
      const hex = () => Math.floor(Math.random() * 16).toString(16);
      const rand = (n) => Array.from({ length: n }, hex).join('');
      targets.push(`${rand(8)}-${rand(4)}-4${rand(3)}-8${rand(3)}-${rand(12)}`);
    }
    for (let i = 0; i < 200; i++) targets.push(`malformed-${i}-${'x'.repeat(i % 7)}`);

    let stateDbUnavailableCount = 0;
    for (const id of targets) {
      const result = locateCodexRollout(id, { homeDir: dir });
      if (result.status === 'state_db_unavailable') stateDbUnavailableCount += 1;
    }
    // The wall-clock p99 bound is deleted -- the state assertion below is the
    // verdict (it names the failure the latency bound stood in for), and 1200 lookups still
    // exercise the volume.
    assert.equal(stateDbUnavailableCount, 0, 'a healthy, readable state DB must never report state_db_unavailable');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('meta: 8 concurrent prepareLaunchPlan calls with unknown tab uuids -> no unhandled rejection', async () => {
  const dir = makeTempDir();
  try {
    makeStateDb(dir).close();
    const calls = [];
    for (let i = 0; i < 8; i++) {
      const tabId = `11111111-1111-4111-8111-11111111111${i}`;
      calls.push(launchPlanWorker.prepareLaunchPlan(baseSpec(dir, {
        args: ['resume', tabId],
        sessionId: tabId,
      })));
    }
    const results = await Promise.all(calls);
    for (const plan of results) {
      assert.equal(plan.blockReason.code, 'launch_resume_target_is_tab');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// A Claude session with a transcript_files ledger row, NO
// agent_sessions row and `--resume <ctm id>` in its startup args must report localHistory 'removed'
// (with the last-seen size) once the file is gone -- never 'never_seen'. Drives the same path the
// deferred restore uses: the read-pool launch-metadata projection over the routed read-only handle,
// then the launch-plan worker's Claude preflight with that projection's ledger.
// ---------------------------------------------------------------------------
test('ledger row + no agent row + --resume <ctm id> + file absent -> localHistory removed, lastSeenBytes from the ledger', async () => {
  const dir = makeTempDir();
  const tempDb = require('../tests/helpers/temp-db');
  const dbModule = require('../db');
  const { ensureTranscriptTables } = require('../lib/transcript-store');
  const { _launchMetadataProjectionForTests: project, _readonlyRoutedDbForTests: routedDb, _resetReadonlyDbForTests: resetRo } = require('../workers/read-pool-worker');
  const ctmId = '66aa2a9a-3f1e-4c55-9d0a-0123456789ab';
  try {
    const db = tempDb.cloneDb(dir);
    const goneJsonl = path.join(dir, 'projects', 'p', `${ctmId}.jsonl`);
    dbModule.dbFor('ctm_sessions').prepare("INSERT INTO ctm_sessions (id, provider, title, cwd) VALUES (?, 'claude', 'o1', ?)").run(ctmId, dir);
    dbModule.dbFor('startup_tasks').prepare('INSERT INTO startup_tasks (ctm_session_id, cmd, args, cwd) VALUES (?, ?, ?, ?)')
      .run(ctmId, 'claude', JSON.stringify(['--resume', ctmId]), dir);
    ensureTranscriptTables(db, { skipFtsBackfill: true });
    db.prepare("INSERT INTO transcript_files (jsonl_path, agent_session_id, ctm_session_id, size, offset, status) VALUES (?, ?, ?, 26801, 26801, 'ok')")
      .run(goneJsonl, ctmId, ctmId);
    assert.equal(dbModule.dbFor('agent_sessions').prepare('SELECT COUNT(*) AS n FROM agent_sessions WHERE ctm_session_id = ?').get(ctmId).n, 0);
    try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* expected: best-effort so the read-only handle sees the rows */ }

    const { extractResumeTarget } = require('../lib/session-history');
    const task = dbModule.dbFor('startup_tasks').prepare('SELECT args FROM startup_tasks WHERE ctm_session_id = ?').get(ctmId);
    const resumeId = extractResumeTarget('claude', JSON.parse(task.args))?.sessionId || '';
    assert.equal(resumeId, ctmId);
    resetRo();
    // server.js _runReadPoolOp rewrites readLaunchMetadata's dbPath to the flip-aware CORE file (op domain 'core'):
    // use the same router so the worker opens exactly the handle production does.
    const routedPath = require('../lib/dal').resolveFlipAwareReadDbPath('core', dbModule.getDbPath());
    assert.notEqual(routedPath, dbModule.getDbPath(), 'the fixture must exercise the rewritten core path, not the base file');
    const launchMetadata = project(routedDb(routedPath), { sessionId: ctmId, resumeId, dbPath: routedPath, baseDbPath: dbModule.getDbPath() });
    resetRo();
    assert.ok(launchMetadata.localTranscriptLedger, 'the projection must find the ledger row by the --resume id');
    assert.equal(launchMetadata.localTranscriptLedger.size, 26801);

    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const plan = await launchPlanWorker.prepareLaunchPlan({
      cmd: path.join(bin, 'claude'), args: ['--resume', ctmId], cwd: dir, homeDir: dir, env: { HOME: dir },
      sessionId: ctmId, launchMetadata, skipProjectConfig: true, skipSkillRepair: true,
      probeMcpGateway: async () => true, probeMemdaMcp: async () => true,
    });
    assert.equal(plan.resume.preflight.code, 'missing_claude_transcript');
    assert.equal(plan.resume.preflight.localHistory, 'removed');
    assert.equal(plan.resume.preflight.lastSeenBytes, 26801);
  } finally {
    try { dbModule.closeDb(); } catch { /* expected: already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('source pin: both readLaunchMetadata payloads hand the worker the base path for the ledger', () => {
  // The interactive
  // prepared-create payload now lives in lib/session-create/prepared.js (runLaunchPlan), while the
  // deferred auto-resume payload stays in server.js (_startDeferredRestoreSessionNow). Both real
  // sources are pinned, and the count is still TWO -- never lowered to one now that the move split
  // them across two files.
  const sites = [
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-create', 'prepared.js'), 'utf8'),
    require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js'),
  ].flatMap((source) => source.split("_runReadPoolOp('readLaunchMetadata', {").slice(1)).map((chunk) => chunk.slice(0, 400));
  assert.ok(sites.length >= 2);
  for (const site of sites) assert.match(site, /baseDbPath: dbModule\.getDbPath\(\)/);
});

// ---------------------------------------------------------------------------
// `runLaunchPlan` used to be declared as a block-scoped
// `const` INSIDE handleCreatePrepared's `try {`, but it is called a SECOND time AFTER that
// block closes -- the "archived transcript restored (rungHook.restored) -> prepare the launch
// again" rung (`try { result = await runLaunchPlan(); } catch (...)`) -- where the const was no
// longer in scope: a ReferenceError whose catch sent the client
// `{ code: 'launch_plan_failed', message: 'Could not prepare this session launch.' }` and
// dropped the session. This test drives exactly that branch.
//
// Driven through the REAL extracted factory: every identifier handleCreatePrepared reads
// is a stub on its dependency host, and the two runLaunchPlan call sites are observed through the
// injected `_launchPlanCoordinator.prepare`. The two prepare results are distinguishable
// (`callIndex`), so "the second one is the one that continues" is a real assertion, not a
// call-count proxy.
// ---------------------------------------------------------------------------
const vm = require('node:vm');
const { leadTransitionTargetPlannerInitializer } = require('../tests/helpers/server-lead-target-planner-source');
const { extractFunctionSource, readLogicalSource } = require('../tests/helpers/source-slice');
// The REAL extracted
// prepared-create factory. The behavioral cases below drive its returned handler, so the whole
// preparation/orchestration body they assert on is production's own -- never a copied surrogate.
const { createPreparedSessionCreate } = require('../lib/session-create/prepared');
// The REAL lead-model-switch runtime module: the sandboxed producer initializer reaches it through
// its own require, so the target planner under test is this module's exported factory's product.
const leadModelSwitchRuntime = require('../lib/lead-model-switch-runtime');
const MODEL_BRIDGE_WIRING_PATH = path.join(__dirname, '..', 'lib', 'server-api-model-bridge-wiring.js');
// handleCreatePrepared
// now reserves through the REAL coding-session generation runtime, which allocates through the
// REAL coordinator, which allocates through the runtime's durable owner op. The fixture wires all
// three in memory (a deterministic owner op stands in for the DB-owner reservation), so "one
// allocation, same generation, typed refusal" are claims about production behavior.
const { createCodingSessionGenerationRuntime } = require('../lib/coding-session-generation-runtime');
const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
const { createLaunchPlanCoordinator } = require('../lib/launch-plan-pool');
const sessionCreateProvider = require('../lib/session-create/provider-process');
const { normalizeMcpProfile } = require('../lib/lifecycle-wake-experiment');

const RESERVED_GENERATION_START = 71;

// server.js's own one-line normalization (`_sessionMcpProfileSetting(source)` =
// `normalizeMcpProfile(source?.mcp_profile ?? source?.mcpProfile)`) expressed through the REAL
// pure normalizer, so a profile this seam accepts/rejects is accepted/rejected by the same
// predicate production uses -- never by a stub that would answer the same for anything.
const realMcpProfileSetting = (source) => normalizeMcpProfile(source?.mcp_profile ?? source?.mcpProfile);

// The generation store under contention: every owner operation rejects the way the DB owner
// surfaces a locked generation table (SQLITE_BUSY -> lib/coding-session-generation-runtime.js's
// untyped-error mapping -> `coding_model_generation_unavailable`). Proving that an invalid
// profile never reaches this op is therefore proving it never depends on store availability.
function sqliteBusyOwnerOp() {
  const calls = [];
  return {
    calls,
    op: async (operation, payload) => {
      calls.push({ operation, payload });
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    },
  };
}

function sequenceOwnerOp(start) {
  const calls = [];
  let counter = start - 1;
  return {
    calls,
    peek: () => counter,
    op: async (operation, payload) => {
      calls.push({ operation, payload });
      counter = Math.max(counter, Number(payload.minimumGeneration) || 0) + 1;
      return { generation: counter };
    },
  };
}

function loadHandleCreatePrepared({
  rungHook, sessions, ownerOp = sequenceOwnerOp(RESERVED_GENERATION_START), wrapReserve = null, blockedIds = null,
  realCoordinator = false, mcpProfileSetting = null, prepareError = null, wsSendThrows = false,
  // The plan the planner seam answers with. Default: the plan with no resume. A caller that
  // needs a RESUME-shaped plan (so the prepared-create body computes the resume-ready estimate)
  // passes a function receiving `{ id, generation, spec, callIndex }`.
  planResult = null, estimate = {},
} = {}) {
  const frames = [];
  const sendAttempts = [];
  const reports = [];
  const prepareCalls = [];
  const handleCreateCalls = [];
  const diagnostics = [];
  const clearedBlocks = [];
  const estimateCalls = [];
  const blocked = blockedIds || new Set();
  const sessionMap = sessions || new Map();
  let warmReads = 0;

  // The runtime reserves THROUGH the coordinator and the coordinator allocates THROUGH the
  // runtime's durable owner op -- server.js's own wiring, in memory.
  let runtime; let coordinator;
  runtime = createCodingSessionGenerationRuntime({
    requestOwner: ownerOp.op,
    getSession: (id) => sessionMap.get(id),
    sessionCreateProvider,
    reportDiagnostic: () => {},
    reserve: (sessionId, minimumGeneration) => coordinator.reserveGeneration(sessionId, minimumGeneration),
  });
  if (typeof wrapReserve === 'function') {
    runtime.reserveSessionGeneration = wrapReserve(runtime.reserveSessionGeneration.bind(runtime));
  }
  // Both record the same `{ id, generation, spec }` shape, so a test assertion reads the same
  // whether it is driving the injected planner seam or the REAL coordinator.
  const recordPrepare = (id, generation, spec) => {
    prepareCalls.push({ id, generation, spec });
    const callIndex = prepareCalls.length;
    // A GENUINE planning failure (the real planner seam rejecting) is what drives the
    // best-effort error-frame path in this fixture -- never a hand-rolled frame.
    if (prepareError) throw prepareError;
    const answer = { agentType: 'claude', resume: null, blockReason: null, callIndex };
    return typeof planResult === 'function' ? planResult({ id, generation, spec, callIndex }) : answer;
  };
  coordinator = realCoordinator
    // The faithful variant: the REAL coordinator (real reservation ledger, real
    // ready/stale/spawning/live transitions, real frozen plans) over the REAL runtime allocator.
    // Nothing but the planner itself is a fixture here.
    ? createLaunchPlanCoordinator({
      prepare: async (spec) => recordPrepare(spec.sessionId, spec.generation, spec),
      allocateGeneration: (request) => runtime.allocateGeneration(request),
    })
    : {
      // Same contract as production's coordinator.reserveGeneration: the caller receives the
      // GENERATION ITSELF (the runtime's own strict "strictly above the floor" check runs on it),
      // not the allocator's `{generation}` envelope.
      reserveGeneration: async (sessionId, minimumGeneration) => (await runtime.allocateGeneration({ sessionId, minimumGeneration })).generation,
      prepare: async (id, generation, spec) => ({ status: 'ready', plan: recordPrepare(id, generation, spec) }),
      markBlocked: () => {},
      markFailed: () => {},
      markSpawning: () => true,
      markLive: () => {},
    };

  const sandbox = {
    console,
    process: { env: {} },
    crypto: { randomUUID: () => 'fixture-generated-id' },
    path,
    fs,
    _ownerRecovery: { rejectRequest: () => null },
    _launchPlanCoordinator: coordinator,
    _codingSessionGenerationRuntime: runtime,
    _codingSessionModelRuntime: require('../lib/coding-session-model-runtime').createCodingSessionModelRuntime({
      getSession: (id) => sessionMap.get(id), requestOwner: ownerOp.op,
    }),
    isSessionResumeBlocked: (id) => blocked.has(id),
    clearSessionResumeBlocked: (id) => { clearedBlocks.push(id); blocked.delete(id); },
    // The handler reads sessions through the injected accessor (exactly what
    // server.js passes from server-state.js), never the raw registry Map.
    getSession: (id) => sessionMap.get(id),
    serverConfig: {
      HOME: '/tmp',
      SHELL: '/bin/zsh',
      CTM_DEV_INSTANCE: '0',
      NODE_ENV: 'test',
      CTM_CODEX_MCP_TRANSPORT_GUARD: '0',
    },
    detectAgentType: () => 'claude',
    extractResumeTarget: () => null,
    // server.js's _sessionMcpProfileSetting, injected. The default is the "no setting anywhere"
    // stub the create cases need; the invalid/valid-profile pair passes the REAL
    // production normalizer (realMcpProfileSetting above) so its accepted/rejected answers are
    // production's own.
    _sessionMcpProfileSetting: mcpProfileSetting || (() => ''),
    _wsSend: (ws, payload) => {
      const parsed = JSON.parse(payload);
      sendAttempts.push(parsed);
      // Model a client socket that dies mid-send, so the four best-effort error frames
      // actually exercise the helper's failure branch.
      if (wsSendThrows) throw new Error('ws send failed: SECRET-SOCKET-51c');
      frames.push(parsed);
    },
    _runReadPoolOp: async () => ({ resolved: null }),
    dbModule: { getDbPath: () => '/tmp/fixture-launch-plan.db' },
    _cacheSessionOwnershipProjection: () => {},
    // Each read is a DIFFERENT warm input: the rung restored the archived transcript, so the
    // second preparation's inputs genuinely moved. A constant input here would let the
    // production warm plan cache serve the first plan to the second preparation and mask which
    // result the caller actually used.
    _launchPlanWarmInputs: async () => {
      warmReads += 1;
      return { transcriptMtimeMs: warmReads * 1000, transcriptSize: warmReads * 10, cwd: '/tmp' };
    },
    AGENT_CLI_CACHE_FILE: '/tmp/fixture-agent-cli-cache.json',
    codexPaths: { codexHome: () => '/tmp/.codex' },
    MEMDA_PORT: 3457,
    _lifecycleWakeExperimentArm: null,
    SESSION_TRANSCRIPT_TRASH_ROOT: '/tmp/fixture-transcript-trash',
    _noteLaunchPlanReadinessGeneration: () => {},
    _readScrollbackSnapshotForRestoreAsync: async () => ({}),
    _resolveMissingTranscriptRung: async () => rungHook || { restored: false, preflight: null },
    _notifyPreparedResumePreflightFailure: () => false,
    _isDeterministicPreflightFailure: () => false,
    _shouldRefreshLaunchReadinessForBlock: () => false,
    _refreshLaunchReadiness: async () => {},
    errorSink: { report: (tag, error) => { reports.push({ tag, error }); } },
    transcriptSource: { copyBakToMissingLive: async () => {} },
    _awaitCodexMcpReadinessForPlan: async () => {},
    // Records every estimate request, so "the estimate reached the create message" is a claim about
    // the ONE value this estimator returned -- never about a value the fixture also planted elsewhere.
    _resumeReadyEstimator: {
      estimate: async (input) => { estimateCalls.push(input); return estimate; },
    },
    _newPtyStartupAttempt: () => ({ id: 'fixture-pty-attempt' }),
    handleCreate: async (ws, msg) => { handleCreateCalls.push(msg); },
    ptyStartupCommitComplete: () => true,
    _rollbackPtyStartupAttempt: async () => ({ closed: true, error: null }),
    recordSessionDiagnostic: (id, event, details) => { diagnostics.push({ id, event, details }); },
    _trustedLaunchPlans: new Set(),
  };
  // This object IS the extracted factory's dependency host -- the same bindings the vm
  // sandbox used to supply, including the REAL generation runtime/coordinator and the controlled
  // env/UUID/logging seams. The handler under test is the factory's own product.
  const fn = createPreparedSessionCreate(sandbox);
  return {
    fn, frames, sendAttempts, reports, prepareCalls, handleCreateCalls, sessions: sessionMap,
    runtime, coordinator, ownerOp, diagnostics, clearedBlocks, blocked, estimateCalls,
  };
}

test('rungHook.restored re-prepares the launch -- the SECOND runLaunchPlan() result is used', async () => {
  const createdSession = { id: 'plan-session', type: 'memda' };
  const ownerOp = sequenceOwnerOp(RESERVED_GENERATION_START);
  const harness = loadHandleCreatePrepared({
    rungHook: { restored: true, preflight: null },
    sessions: new Map([['plan-session', createdSession]]),
    ownerOp,
  });
  const ws = { readyState: 1 };
  const result = await harness.fn(ws, {
    id: 'plan-session',
    _isRestore: true,
    cwd: '/tmp',
    args: ['--resume', 'plan-session'],
  });

  // The durable reservation happens ONCE for the whole create -- the re-prepare after the
  // rung restore reuses that exact generation instead of minting a second one.
  assert.equal(ownerOp.calls.length, 1, 'one allocation for the whole create, re-prepare included');
  assert.equal(ownerOp.calls[0].payload.ctmSessionId, 'plan-session');
  assert.equal(ownerOp.calls[0].payload.minimumGeneration, 0, 'a create has no caller floor to raise');
  assert.equal(harness.prepareCalls.length, 2, 'the restored rung must prepare the launch a second time');
  assert.equal(harness.prepareCalls[0].generation, RESERVED_GENERATION_START);
  assert.equal(harness.prepareCalls[1].generation, RESERVED_GENERATION_START, 'the re-prepare reuses the ONE reserved generation');
  assert.deepEqual(
    harness.frames.filter((frame) => frame.code === 'launch_plan_failed'),
    [],
    'the restored rung must not fall into the "Could not prepare this session launch." catch',
  );
  assert.equal(harness.handleCreateCalls.length, 1, 'the launch must continue natively after the re-prepare');
  assert.equal(
    harness.handleCreateCalls[0]._preparedLaunchPlan.callIndex,
    2,
    'the plan from the SECOND runLaunchPlan() call is the one handed to handleCreate -- the first call\'s plan must not be reused',
  );
  assert.equal(result, createdSession);
});

// The four best-effort error frames now share ONE bounded
// `sendPreparedError` closure. This is the behavioral coverage for its failure branch: a GENUINE
// planning failure (the real planner seam rejecting) reaches the best-effort send, the send throws,
// and the failure is reported exactly once with a FIXED code/message instead of being swallowed --
// while the public frame, the refusal, the single generation reservation and the absence of any PTY
// create all stay exactly as before.
test('a planning failure whose best-effort error frame cannot be sent reports ONCE, bounded, and still refuses the create', async () => {
  const ownerOp = sequenceOwnerOp(RESERVED_GENERATION_START);
  const planningError = Object.assign(new Error('planner exploded: SECRET-PAYLOAD-7c1'), { code: 'launch_plan_exploded' });
  const harness = loadHandleCreatePrepared({
    sessions: new Map(),
    ownerOp,
    prepareError: planningError,
    wsSendThrows: true,
  });
  const ws = { readyState: 1 };
  const result = await harness.fn(ws, { id: 'plan-failed-send', cwd: '/tmp', args: ['--resume', 'plan-failed-send'] });

  assert.equal(result, null, 'a planning failure must still refuse the create');
  assert.equal(ownerOp.calls.length, 1, 'the durable generation is reserved exactly once');
  assert.equal(harness.prepareCalls.length, 1, 'the REAL planner seam was reached exactly once');
  assert.equal(harness.handleCreateCalls.length, 0, 'no PTY create is attempted');
  // Positive control: the frame handed to the failing send is the UNCHANGED public payload. The
  // advisory `create-accepted` is attempted first; its
  // failed send is handled silently and never reported, so the error frame stays the one report.
  assert.deepEqual(harness.sendAttempts.map((f) => f.type), ['create-accepted', 'error']);
  assert.deepEqual(harness.sendAttempts[1], {
    type: 'error',
    code: 'launch_plan_exploded',
    message: 'Could not prepare this session launch.',
  });
  assert.deepEqual(harness.frames, [], 'the frame that failed to send is never delivered');
  // The ONE approved behavior change: the failed best-effort send is reported, once, bounded.
  assert.equal(harness.reports.length, 1, 'exactly one bounded report');
  assert.equal(harness.reports[0].tag, 'prepared-create:error-frame-send');
  assert.equal(harness.reports[0].error.code, 'prepared_create_error_frame_send_failed');
  assert.equal(harness.reports[0].error.message, 'Prepared-create error frame could not be delivered.');
  const reported = `${harness.reports[0].error.code} ${harness.reports[0].error.message}`;
  assert.ok(!reported.includes('SECRET-PAYLOAD-7c1'), 'the raw planning error must never leak into the report');
  assert.ok(!reported.includes('SECRET-SOCKET'), 'the raw send error must never leak into the report');
});

// The same archive-restore rung, but under the REAL coordinator. The test above
// drives handleCreatePrepared through the fixture's injected planner seam, which cannot see the
// coordinator's own supersession gate; this variant injects the REAL coordinator, so the rung's
// second preparation is a real `coordinator.prepare(id, <the same generation>, ...)` call -- the
// call production actually makes at server.js:37437. It must still complete the create from the
// SECOND preparation, under ONE durable allocation. Until the coordinator gains an explicit
// current-plan replacement (per-preparation opaque attempt fencing), the second prepare answers
// {status:'stale'} (lib/launch-plan-pool.js:483) and server.js:37446 drops the create, so this
// test FAILS: that failure is the intended regression evidence, not a reason to relax it.
test('regression: the archive-restored rung re-prepare under the REAL coordinator must complete the create with the SECOND plan', async () => {
  const createdSession = { id: 'real-coordinator-session', type: 'memda' };
  const sessionId = createdSession.id;
  const ownerOp = sequenceOwnerOp(RESERVED_GENERATION_START);
  const harness = loadHandleCreatePrepared({
    rungHook: { restored: true, preflight: null },
    sessions: new Map([[sessionId, createdSession]]),
    ownerOp,
    realCoordinator: true,
  });

  const result = await harness.fn({ readyState: 1 }, {
    id: sessionId,
    _isRestore: true,
    cwd: '/tmp',
    args: ['--resume', sessionId],
  });

  assert.equal(ownerOp.calls.length, 1, 'one durable allocation for the whole create, re-prepare included');
  assert.equal(ownerOp.calls[0].payload.ctmSessionId, sessionId);
  assert.equal(ownerOp.calls[0].payload.minimumGeneration, 0, 'a create has no caller floor to raise');
  assert.equal(harness.prepareCalls.length, 2, 'the restored rung must reach the REAL coordinator a second time');
  assert.equal(harness.prepareCalls[0].id, sessionId);
  assert.equal(harness.prepareCalls[1].id, sessionId);
  assert.equal(harness.prepareCalls[0].generation, RESERVED_GENERATION_START);
  assert.equal(harness.prepareCalls[1].generation, RESERVED_GENERATION_START, 'the re-prepare reuses the ONE reserved generation');
  assert.equal(harness.handleCreateCalls.length, 1, 'the create must complete after the re-prepare');
  assert.equal(
    harness.handleCreateCalls[0]._preparedLaunchPlan.callIndex,
    2,
    'the plan from the SECOND preparation is the one handed to handleCreate',
  );
  assert.equal(harness.handleCreateCalls[0]._preparedLaunchPlan.generation, RESERVED_GENERATION_START);
  assert.equal(result, createdSession);
  assert.deepEqual(
    harness.frames.filter((frame) => frame.code === 'launch_plan_failed'),
    [],
    'a superseded re-prepare must not be reported as a launch-plan failure either',
  );
});

// ---------------------------------------------------------------------------
// EVERY resume create crashed with
//   TypeError: Cannot add property resumeReadyEstimate, object is not extensible
// at lib/session-create/prepared.js's estimate step. The plan the coordinator hands back is
// deep-frozen by lib/launch-plan-pool.js's deepFreezePlan() AND registered in `_trustedLaunchPlans`
// by identity (lib/session-create/identity.js), so the write threw in this strict-mode module and
// replaced-by-copy would fail the trusted-plan check. The estimate therefore rides on the CREATE
// MESSAGE (`_resumeReadyEstimate`), exactly like `_restoreSeedSnapshot`.
//
// `realCoordinator: true` is what makes this a real proof: the plan below is frozen by production's
// OWN deepFreezePlan() inside the coordinator, never by a hand-rolled Object.freeze in this fixture.
//
// Red-first: against the pre-fix prepared.js, this fixture's create threw when the estimate step
// tried to write onto the frozen plan.
// ---------------------------------------------------------------------------
test('the resume-ready estimate rides on the create message and is never written onto the frozen plan', async () => {
  const sessionId = 'eta-resume';
  const estimate = { etaMs: 4321, etaP90Ms: 9000, etaSource: 'test-estimator' };
  const session = { id: sessionId, type: 'memda' };
  const harness = loadHandleCreatePrepared({
    sessions: new Map([[sessionId, session]]),
    realCoordinator: true,
    estimate,
    // A RESUME-shaped plan (the estimate is only computed for one), through the real coordinator.
    planResult: ({ callIndex }) => ({
      agentType: 'claude',
      resume: { preflight: { transcriptSize: 26801, transcriptPath: '/tmp/eta-transcript.jsonl' } },
      blockReason: null,
      callIndex,
    }),
  });

  const result = await harness.fn({ readyState: 1 }, {
    id: sessionId, _isRestore: true, cwd: '/tmp', args: ['--resume', sessionId],
  });

  // (a) no throw, no rollback/error frame, and the create completed.
  // session-create-accept-then-complete the advisory create-accepted is not a failure frame.
  const failureFrames = harness.frames.filter((f) => f && f.type !== 'create-accepted');
  assert.deepEqual(failureFrames, [], `the resume create must not fail: ${JSON.stringify(harness.frames)}`);
  assert.equal(result, session, 'the create must complete and return the created session');

  // (b) it reached the provider step exactly once.
  assert.equal(harness.handleCreateCalls.length, 1, 'the create must reach the provider step exactly once');
  const preparedMsg = harness.handleCreateCalls[0];

  // (c) the plan is the pool's own frozen plan, unmodified -- still the identity this create
  // registered as trusted, and never carrying the estimate.
  assert.ok(preparedMsg._preparedLaunchPlan, 'the provider step must receive the prepared plan');
  assert.equal(Object.isFrozen(preparedMsg._preparedLaunchPlan), true, 'the plan must arrive frozen exactly as the pool returns it');
  assert.equal(
    Object.prototype.hasOwnProperty.call(preparedMsg._preparedLaunchPlan, 'resumeReadyEstimate'),
    false,
    'the estimate must never be stamped onto the frozen launch plan',
  );

  // (d) the estimate the estimator returned is what the provider step receives.
  assert.deepEqual(harness.estimateCalls, [{ agentType: 'claude', fileSizeBytes: 26801 }], 'the estimator is asked for this resume exactly once');
  assert.equal(preparedMsg._resumeReadyEstimate, estimate, 'the estimator\'s own value is what travels to the provider step');
});

// ---------------------------------------------------------------------------
// The create path's reservation is the ONLY source of a
// launch generation. A refused reservation is a typed, client-visible refusal and produces no
// plan and no session.
// ---------------------------------------------------------------------------
test('a refused durable reservation sends a typed client-visible error and never plans or creates', async () => {
  // The durable allocator advances even when the reservation is refused (the same
  // "a cancelled reservation is still consumed" contract as tests/launch-plan-pool.test.js), so
  // the SECOND call here succeeds strictly above the spent number.
  const ownerOp = (() => {
    const calls = [];
    let counter = RESERVED_GENERATION_START - 1;
    return {
      calls,
      op: async (operation, payload) => {
        calls.push({ operation, payload });
        counter = Math.max(counter, Number(payload.minimumGeneration) || 0) + 1;
        if (calls.length === 1) throw Object.assign(new Error('owner gone'), { code: 'ECONNRESET' });
        return { generation: counter };
      },
    };
  })();
  const harness = loadHandleCreatePrepared({ ownerOp });
  const result = await harness.fn({ readyState: 1 }, { id: 'refused-session', cwd: '/tmp', args: ['--resume', 'refused-session'] });

  assert.equal(result, null);
  assert.equal(ownerOp.calls.length, 1);
  assert.equal(ownerOp.calls[0].operation, 'reserveCodingSessionGeneration');
  assert.equal(ownerOp.calls[0].payload.ctmSessionId, 'refused-session');
  const errorFrame = harness.frames.find((frame) => frame.type === 'error');
  assert.ok(errorFrame, JSON.stringify(harness.frames));
  assert.equal(errorFrame.code, 'coding_model_generation_unavailable', 'the client sees the TYPED refusal, not a generic failure');
  assert.match(errorFrame.message, /Launch refused/);
  assert.equal(harness.prepareCalls.length, 0, 'no plan is prepared under a refused reservation');
  assert.equal(harness.handleCreateCalls.length, 0, 'no session is created under a refused reservation');
  assert.deepEqual(
    harness.diagnostics.filter((row) => row.event === 'launch-generation-refused').map((row) => row.details.code),
    ['coding_model_generation_unavailable'],
  );
  // The refusal is consumed: the next lifetime for this id gets a strictly higher number.
  const next = await harness.coordinator.reserveGeneration('refused-session', 0);
  assert.equal(next, RESERVED_GENERATION_START + 1, 'the refused reservation is consumed, never re-minted');
});

// ---------------------------------------------------------------------------
// A deterministic validation-order regression exposed by the staged pre-commit hook
// (tests-e2e/session-mcp-profile-e2e.test.js T5): the original
// turned reserveSessionGeneration into an AWAITED durable owner request placed before
// handleCreatePrepared's pure mcp_profile validation, so under generation-store contention
// (SQLITE_BUSY) an unrecognized profile was answered with `coding_model_generation_unavailable`
// and the client's `mcp_profile_invalid` frame never arrived -- the refusal order became a
// function of DB availability, and a request that is invalid on its face consumed a reservation.
//
// The proof is the ALLOCATOR's own call log, not elapsed time: the injected owner op below
// rejects every operation the way a locked store does, so "it was never consulted" is observable
// as zero recorded operations.
// ---------------------------------------------------------------------------
test('an unrecognized mcp_profile is refused before the durable reservation -- the busy allocator is never consulted', async () => {
  // `mcp_profile` and `mcpProfile` are the two spellings handleCreatePrepared's own read accepts
  // (`preparedMsg.mcp_profile ?? preparedMsg.mcpProfile`); both are validated by the same pure
  // check, ahead of any durable work, so drive both rather than assuming one.
  for (const field of ['mcp_profile', 'mcpProfile']) {
    const sessionId = `invalid-profile-${field}`;
    const blockedSession = { id: sessionId, _resumeBlocked: true };
    const sessions = new Map([[sessionId, blockedSession]]);
    const ownerOp = sqliteBusyOwnerOp();
    let reservations = 0;
    const harness = loadHandleCreatePrepared({
      sessions,
      ownerOp,
      blockedIds: new Set([sessionId]),
      mcpProfileSetting: realMcpProfileSetting,
      // The reservation entry itself, counted through the fixture's existing wrap seam: a
      // reservation attempt that never reached the owner op would still be a regression.
      wrapReserve: (reserve) => async (id, minimumGeneration) => {
        reservations += 1;
        return reserve(id, minimumGeneration);
      },
    });

    const result = await harness.fn({ readyState: 1 }, {
      id: sessionId, cwd: '/tmp', args: ['--resume', sessionId], [field]: 'garbage',
    });

    assert.equal(result, null, `${field}: an invalid profile creates nothing`);
    assert.equal(ownerOp.calls.length, 0, `${field}: no durable owner operation may be issued for an invalid profile`);
    assert.equal(reservations, 0, `${field}: no launch generation may be reserved for an invalid profile`);
    const errors = harness.frames.filter((frame) => frame.type === 'error');
    assert.equal(errors.length, 1, `${field}: exactly one refusal frame -- never a generation refusal too: ${JSON.stringify(harness.frames)}`);
    assert.equal(errors[0].code, 'mcp_profile_invalid', `${field}: the caller must get the profile refusal, not a store-availability one`);
    assert.match(errors[0].message, /Unknown mcp_profile/);
    assert.equal(harness.prepareCalls.length, 0, `${field}: the planner is never reached`);
    assert.equal(harness.handleCreateCalls.length, 0, `${field}: no session is created`);
    // The pure check runs BEFORE the resume-block clearing, so a blocked id keeps its
    // block: an invalid request must not unblock a session as a side effect.
    assert.deepEqual(harness.clearedBlocks, [], `${field}: nothing may clear a resume block`);
    assert.equal(blockedSession._resumeBlocked, true, `${field}: the existing resume block survives`);
    assert.equal(sessions.get(sessionId), blockedSession, `${field}: the session object is untouched`);
    assert.deepEqual(harness.diagnostics, [], `${field}: no launch-generation-refused diagnostic is recorded`);
  }
});

// The control for the test above: moving the pure validation earlier must not have moved a VALID
// profile off the durable path. Same unavailable allocator, an explicitly accepted profile
// ('none', accepted by the REAL normalizer), and the reservation is attempted exactly once and
// reported with its own typed refusal.
test('control: an accepted mcp_profile still reserves exactly once and reports the typed generation refusal', async () => {
  const sessionId = 'valid-profile';
  const ownerOp = sqliteBusyOwnerOp();
  let reservations = 0;
  const harness = loadHandleCreatePrepared({
    ownerOp,
    mcpProfileSetting: realMcpProfileSetting,
    wrapReserve: (reserve) => async (id, minimumGeneration) => {
      reservations += 1;
      return reserve(id, minimumGeneration);
    },
  });

  const result = await harness.fn({ readyState: 1 }, {
    id: sessionId, cwd: '/tmp', args: ['--resume', sessionId], mcp_profile: 'none',
  });

  assert.equal(result, null);
  assert.equal(reservations, 1, 'a VALID profile still reserves exactly once');
  assert.equal(ownerOp.calls.length, 1, 'a VALID profile still reaches the durable reservation exactly once');
  assert.equal(ownerOp.calls[0].operation, 'reserveCodingSessionGeneration');
  assert.equal(ownerOp.calls[0].payload.ctmSessionId, sessionId);
  assert.equal(
    harness.frames.filter((frame) => frame.code === 'mcp_profile_invalid').length,
    0,
    `an accepted profile must never be refused as invalid: ${JSON.stringify(harness.frames)}`,
  );
  const errorFrame = harness.frames.find((frame) => frame.type === 'error');
  assert.ok(errorFrame, JSON.stringify(harness.frames));
  assert.equal(
    errorFrame.code,
    'coding_model_generation_unavailable',
    'a store that cannot serve the reservation is still reported with the typed generation refusal',
  );
  assert.equal(harness.prepareCalls.length, 0, 'no plan is prepared under a refused reservation');
  assert.equal(harness.handleCreateCalls.length, 0, 'no session is created under a refused reservation');
  assert.deepEqual(
    harness.diagnostics.filter((row) => row.event === 'launch-generation-refused').map((row) => row.details.code),
    ['coding_model_generation_unavailable'],
  );
});

// A confirmed remaining production gap (owned by the production worker): the reservation
// helper proves the captured lifetime current and RETURNS. handleCreatePrepared then resumes and
// trusts that result without re-proving it, so a session that appeared during the await is
// treated as the thing this launch owns -- its resume block is dropped and the launch proceeds.
// The production fix is a private successful-reservation receipt plus a synchronous caller-side
// revalidation immediately after the await; until it lands, this test must FAIL rather than
// accommodate the gap.
test('regression: a session that appears between the reservation helper and the caller continuation is never dropped, planned or created', async () => {
  const sessionId = 'reserve-race';
  const replacement = { id: sessionId, _resumeBlocked: true };
  const ownerOp = sequenceOwnerOp(131);
  const sessions = new Map();
  const harness = loadHandleCreatePrepared({
    sessions,
    ownerOp,
    blockedIds: new Set([sessionId]),
    wrapReserve: (reserve) => async (id, minimumGeneration) => {
      const result = await reserve(id, minimumGeneration);
      // The queued microtask: the helper has already proved there was NO session for this id and
      // the caller has not resumed yet, so this new lifetime is invisible to both.
      sessions.set(id, replacement);
      return result;
    },
  });

  const result = await harness.fn({ readyState: 1 }, { id: sessionId, cwd: '/tmp', args: ['--resume', sessionId] });

  assert.equal(result, null, 'a create whose lifetime moved during the reservation await must be refused');
  assert.equal(replacement._resumeBlocked, true, 'the replacement\'s resume block must not be dropped');
  assert.deepEqual(harness.clearedBlocks, [], 'nothing may clear a resume block on a lifetime this launch does not own');
  assert.equal(sessions.get(sessionId), replacement);
  assert.equal(ownerOp.calls.length, 1, 'the reservation itself still happened exactly once');
  assert.equal(harness.prepareCalls.length, 0, 'nothing is planned under the superseded reservation');
  assert.equal(harness.handleCreateCalls.length, 0, 'no session is created for the superseded reservation');
});

// ---------------------------------------------------------------------------
// The restart-watcher-close and CJS-scope-lint fix:
// _loadCursorLocalStoreMessagesForSession's cold-miss Cursor reconstruction built its
// _loadCursorConversationOffThread payload with three identifiers the function never bound
// (`ctm` x2, `scrollback` x1 -- leftovers from the per-table row reads the compact identity
// replaced). The ReferenceError was thrown while the object literal was evaluated, so the
// surrounding catch returned null on EVERY call: the Cursor local-store fallback had never run.
//
// Driven through the same vm-sandbox extraction seam as above. The read-pool ops the
// function fans out to are stubs, so `_loadCursorConversationOffThread` is observed directly at
// its call boundary (the seam this fix names).
//
// (i) feeds the identity the function actually resolves timestamps from; (ii) feeds the
// REAL compact-identity shape the read-pool op `getSessionIdentitiesCompact` produces
// (lib/transcript-read-ops.js readSessionIdentities -- ctmCwd/scrollbackCwd/primaryAgentSessionId/
// ... and NO timestamp fields at all), which is the case that proves the call boundary is reached.
// ---------------------------------------------------------------------------

// Exactly the key set lib/transcript-read-ops.js:119-141 emits for a Cursor session.
function realCompactCursorIdentity() {
  return {
    ctmSessionId: 'cursor-ctm-session',
    primaryAgentSessionId: 'cursor-agent-primary',
    primaryJsonlPath: '',
    primaryProjectPath: '/tmp/cursor-project',
    primaryProvider: 'cursor',
    primaryFileSize: 0,
    agentSessionIds: ['cursor-agent-primary', 'cursor-agent-secondary'],
    agentWorkspaces: [{ projectPath: '/tmp/cursor-project', gitBranch: '' }],
    ctmCwd: '/tmp/cursor-project',
    ctmProjectPath: '/tmp/cursor-project',
    ctmProvider: 'cursor',
    scrollbackAgentType: 'cursor',
    scrollbackAgentSessionId: 'cursor-agent-scrollback',
    scrollbackProviderResumeId: 'cursor-resume-id',
    scrollbackCwd: '/tmp/cursor-project',
    scrollbackCmd: '',
  };
}

function loadCursorLocalStoreLoader({ identity, rows = [], store = null, sessions } = {}) {
  const serverPath = path.join(__dirname, '..', 'server.js');
  const server = readLogicalSource('packages/ctm/server.js'); // Split loader -> pre-split program
  const offThreadCalls = [];
  const importCalls = [];
  const identityRequests = [];
  const errors = [];
  const sandbox = {
    console: {
      log: () => {},
      warn: () => {},
      error: (...args) => errors.push(args.map(String).join(' ')),
    },
    cursorConversationStore: { loadCursorConversationForSession: () => { throw new Error('main-thread store load reached'); } },
    _loadCompactSessionIdentityOffThread: async (id) => { identityRequests.push(id); return identity; },
    _resolveOwnerCtmSessionId: () => '',
    sessions: sessions || new Map(),
    normalizeAgentType: (value) => String(value || '').toLowerCase(),
    _fetchSessionMessagesArrayOffThread: async () => rows,
    requestCursorConversationImport: (reason) => { importCalls.push(reason); },
    _loadCursorConversationOffThread: async (options) => { offThreadCalls.push(options); return store; },
  };
  vm.runInNewContext(
    `${extractFunctionSource(server, '_loadCursorLocalStoreMessagesForSession', { kind: 'function', sourcePath: serverPath }).text}\nthis._fn = _loadCursorLocalStoreMessagesForSession;`,
    sandbox,
  );
  return { fn: sandbox._fn, offThreadCalls, importCalls, identityRequests, errors };
}

const CURSOR_MESSAGES_STORE = {
  agentId: 'cursor-agent-primary',
  name: 'cursor-store',
  messages: [{ role: 'user', text: 'hello', timestamp: '2026-05-01T00:00:00.000Z' }],
};

test('(i): the identity timestamps reach _loadCursorConversationOffThread as non-empty createdAt/updatedAt', async () => {
  const identity = {
    ...realCompactCursorIdentity(),
    primaryAgent: {
      created_at: '2026-05-01T10:00:00.000Z',
      modified_at: '2026-05-02T11:00:00.000Z',
      updated_at: '2026-05-03T12:00:00.000Z',
    },
  };
  const harness = loadCursorLocalStoreLoader({ identity, store: CURSOR_MESSAGES_STORE });

  const result = await harness.fn('cursor-session');

  assert.deepEqual(harness.errors, [], 'the cold-miss reconstruction must not be swallowed by the surrounding catch');
  assert.equal(harness.offThreadCalls.length, 1, '_loadCursorConversationOffThread must be called exactly once');
  const options = harness.offThreadCalls[0];
  assert.equal(options.createdAt, identity.primaryAgent.created_at, 'createdAt must be the identity field, not empty');
  assert.equal(options.updatedAt, identity.primaryAgent.modified_at, 'updatedAt prefers modified_at from the identity');
  assert.notEqual(options.createdAt, '');
  assert.notEqual(options.updatedAt, '');
  assert.equal(options.cwd, identity.ctmCwd);
  assert.deepEqual(
    [...options.agentSessionIds].sort(),
    ['cursor-agent-primary', 'cursor-agent-scrollback', 'cursor-agent-secondary', 'cursor-resume-id', 'cursor-session'],
  );
  assert.deepEqual(harness.importCalls, ['cursor-cache-miss'], 'the cache-miss import is still kicked first');
  assert.equal(result?.source, 'cursor-local-store');
  assert.equal(result?.cacheFresh, false);
  assert.deepEqual(result?.messages, CURSOR_MESSAGES_STORE.messages);
  assert.equal(result?.cursorAgentId, 'cursor-agent-primary');
});

test('(ii): the real compact identity (no timestamp fields) still reaches the reconstruction instead of throwing into the catch', async () => {
  const harness = loadCursorLocalStoreLoader({ identity: realCompactCursorIdentity(), store: CURSOR_MESSAGES_STORE });

  const result = await harness.fn('cursor-session');

  assert.deepEqual(harness.errors, [], 'a real identity must not produce a ReferenceError log line');
  assert.equal(harness.offThreadCalls.length, 1, 'the formerly dead branch must execute');
  assert.equal(harness.offThreadCalls[0].createdAt, '', 'the compact identity carries no created_at -- the chain resolves empty');
  assert.equal(harness.offThreadCalls[0].updatedAt, '', 'the compact identity carries no updated_at/modified_at -- the chain resolves empty');
  assert.equal(result?.source, 'cursor-local-store');
  assert.equal(result?.messages.length, 1);
});

// ---------------------------------------------------------------------------
// _prepareLeadTransitionTargetPlan is the lead-model switch's target
// preparation. It must reserve exactly ONE generation above the source lifetime's floor, hand the
// reserved generation to the planner, and refuse a "successful" target plan whenever the source
// lifetime moved (or the caller aborted) while it was awaiting -- proved by entry into the
// intended stage, never by elapsed time.
//
// Driven through a vm sandbox over the ACTUAL server model/bridge producer wiring: the
// _prepareLeadTransitionTargetPlan initializer expression is sliced out by AST range and evaluated
// with its require resolving to the REAL lib/lead-model-switch-runtime module, so the planner, the
// coordinator and the generation runtime are all the real ones while the metadata/warm-input
// awaits are stubs the test gates explicitly.
//
// Scope note: this is the TARGET-PREPARATION half only. It is deliberately not a claim
// that the live server/browser switch transition works end to end -- that is a separate proof.
// ---------------------------------------------------------------------------

function deferredGate() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function loadPrepareLeadTransitionTargetPlan({
  sessions, ownerOp = sequenceOwnerOp(141), planHook = null, metadataHook = null, warmInputHook = null,
  agentType = 'claude',
} = {}) {
  const wiringSource = fs.readFileSync(MODEL_BRIDGE_WIRING_PATH, 'utf8');
  const prepareCalls = [];
  const readPoolCalls = [];
  const warmInputCalls = [];
  const cacheCalls = [];
  const notedPlans = [];
  const sessionMap = sessions || new Map();

  let runtime; let coordinator;
  runtime = createCodingSessionGenerationRuntime({
    requestOwner: ownerOp.op,
    getSession: (id) => sessionMap.get(id),
    sessionCreateProvider,
    reportDiagnostic: () => {},
    reserve: (sessionId, minimumGeneration) => coordinator.reserveGeneration(sessionId, minimumGeneration),
  });
  coordinator = createLaunchPlanCoordinator({
    prepare: async (spec) => {
      prepareCalls.push(spec);
      if (typeof planHook === 'function') return planHook(spec, prepareCalls.length);
      // A FAITHFUL plan: its argv and its resume metadata AGREE (the planner refuses an inconsistent
      // pair), so the fixture derives the metadata from the argv it was handed.
      const resumeIndex = spec.args.indexOf('--resume');
      const resumeId = resumeIndex >= 0 ? String(spec.args[resumeIndex + 1] || '') : '';
      return {
        agentType,
        args: spec.args,
        cwd: spec.cwd,
        projectEnv: {},
        resume: resumeId ? { sessionId: resumeId, providerResumeId: resumeId } : null,
        blockReason: null,
        planIndex: prepareCalls.length,
      };
    },
    allocateGeneration: (request) => runtime.allocateGeneration(request),
  });

  const sandbox = {
    console,
    path,
    // The producer's own require, restricted to the one module the server initializer names: the
    // planner then comes from the REAL exported factory, not from a test-local copy of its body.
    // (`process.env` is the module's own invocation-time read -- see the factory's comment.)
    require: (request) => {
      if (request === './lead-model-switch-runtime') return leadModelSwitchRuntime;
      throw new Error(`unexpected require from the server target-planner initializer: ${request}`);
    },
    getSession: (id) => sessionMap.get(id),
    detectAgentType: () => agentType,
    // The REAL argv reader, for both agents. A stub cannot model the distinction the production
    // guard cares about: `--resume`/`-r` IS a resume selector, while a `--session-id` operand (or a
    // `--resume` spelled inside another option's OPERAND, e.g. `--append-system-prompt --resume`) is
    // not. A constant stub reports a resume target for argv that has none (and misses one that has a
    // different id), which turns a legitimate fresh plan into a false 'inconsistent'/'changed'.
    extractResumeTarget: (agent, args) => sessionHistory.extractResumeTarget(agent, args),
    _codingSessionGenerationRuntime: runtime,
    _codingSessionModelRuntime: createCodingSessionModelRuntime({
      getSession: (id) => sessionMap.get(id), requestOwner: ownerOp.op,
    }),
    _launchPlanCoordinator: coordinator,
    _runReadPoolOp: async (operation, payload, options) => {
      readPoolCalls.push({ operation, payload, options });
      if (typeof metadataHook === 'function') return metadataHook(payload, readPoolCalls.length);
      return { resolved: null };
    },
    dbModule: { getDbPath: () => '/tmp/lead-transition.db' },
    _cacheSessionOwnershipProjection: (sessionId, projection) => { cacheCalls.push({ sessionId, projection }); },
    _sessionMcpProfileSetting: () => '',
    _launchPlanWarmInputs: async (input) => {
      warmInputCalls.push(input);
      if (typeof warmInputHook === 'function') return warmInputHook(input, warmInputCalls.length);
      return { transcriptMtimeMs: warmInputCalls.length, transcriptSize: 1, cwd: input.cwd };
    },
    serverConfig: { HOME: '/tmp', CTM_CODEX_MCP_TRANSPORT_GUARD: '0' },
    AGENT_CLI_CACHE_FILE: '/tmp/lead-agent-cli-cache.json',
    codexPaths: { codexHome: () => '/tmp/.codex' },
    MEMDA_PORT: 3457,
    SESSION_TRANSCRIPT_TRASH_ROOT: '/tmp/lead-transcript-trash',
    _noteLaunchPlanReadinessGeneration: (plan) => { notedPlans.push(plan); },
  };
  // The helper reads the SAME fixture bindings through its live state and module namespaces.
  Object.assign(sandbox, { S: sandbox, runCtm: sandbox, apiInstance: sandbox, wsOutbound: sandbox, pdbOwner: sandbox });
  vm.runInNewContext(
    `this._fn = (${leadTransitionTargetPlannerInitializer(wiringSource)});`,
    sandbox,
  );
  return {
    fn: sandbox._fn, prepareCalls, readPoolCalls, warmInputCalls, cacheCalls, notedPlans,
    sessions: sessionMap, runtime, coordinator, ownerOp,
  };
}

function leadTransitionSession(id, overrides = {}) {
  return {
    id,
    cmd: 'claude',
    args: ['--resume', 'lead-source-thread'],
    cwd: '/tmp',
    // The canonical provider THREAD and model generation (0 is legitimate). The generation is
    // NOT the generic launch counter, which stays beside it as an independent physical floor.
    _claudeSessionId: 'lead-source-thread',
    _modelProcessGeneration: 12,
    _launchPlanGeneration: 12,
    _terminalLifecycleCounter: 4,
    ...overrides,
  };
}

// The same fixture as a CODEX source. Only Codex still gathers warm-plan inputs, so the
// fence-across-the-warm-input-read cases below are Codex cases; the canonical owner of a codex
// lifetime is its `_providerResumeId` (lib/coding-session-model-runtime.js snapshot()).
function leadTransitionCodexSession(id, overrides = {}) {
  return leadTransitionSession(id, {
    cmd: 'codex',
    args: ['resume', 'lead-source-thread'],
    _providerResumeId: 'lead-source-thread',
    ...overrides,
  });
}

test('_prepareLeadTransitionTargetPlan reserves ONCE above the source floor and returns an agreeing target plan', async () => {
  const sessionId = 'lead-transition-session';
  const session = leadTransitionSession(sessionId);
  const ownerOp = sequenceOwnerOp(141);
  const harness = loadPrepareLeadTransitionTargetPlan({ sessions: new Map([[sessionId, session]]), ownerOp });

  const result = await harness.fn({ sessionId, source: { processGeneration: 12, providerThreadId: 'lead-source-thread' }, target: { modelId: 'opus' } });

  assert.equal(result.ok, true, JSON.stringify({ result }));
  assert.equal(result.sourceGeneration, 12);
  assert.equal(result.generation, 141);
  assert.equal(result.launchPlan.generation, 141, 'the returned plan carries the reserved generation');
  assert.equal(result.launchPlan.sessionId, sessionId);
  assert.equal(ownerOp.calls.length, 1, 'exactly one reservation for one target preparation');
  assert.equal(ownerOp.calls[0].payload.ctmSessionId, sessionId);
  assert.equal(ownerOp.calls[0].payload.minimumGeneration, 12, 'the source lifetime floor is what the allocation must clear');
  assert.equal(session._launchPlanGeneration, 12, 'the SOURCE generation is never rewritten by target preparation');
  assert.equal(harness.readPoolCalls.length, 1);
  assert.equal(harness.readPoolCalls[0].operation, 'readLaunchMetadata');
  assert.equal(harness.readPoolCalls[0].payload.sessionId, sessionId);
  assert.equal(harness.readPoolCalls[0].payload.baseDbPath, '/tmp/lead-transition.db');
  assert.equal(harness.readPoolCalls[0].options.timeoutMs, 10_000);
  assert.equal(harness.prepareCalls.length, 1);
  assert.equal(harness.prepareCalls[0].generation, 141);
  assert.equal(harness.prepareCalls[0].sessionId, sessionId);
  assert.equal(harness.prepareCalls[0].isRestore, true);
  assert.deepEqual(harness.notedPlans, [result.launchPlan]);
});

test('the real target factory accepts canonical model generation zero independently of a larger physical launch floor', async () => {
  const sessionId = 'lead-model-generation-zero';
  const session = leadTransitionSession(sessionId, { _modelProcessGeneration: 0, _claudeSessionId: 'lead-source-thread' });
  const ownerOp = sequenceOwnerOp(141);
  const harness = loadPrepareLeadTransitionTargetPlan({ sessions: new Map([[sessionId, session]]), ownerOp });
  const result = await harness.fn({ sessionId, source: { processGeneration: 0, providerThreadId: 'lead-source-thread' }, target: { modelId: 'opus' } });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.sourceGeneration, 0);
  assert.equal(ownerOp.calls.length, 1);
  assert.equal(ownerOp.calls[0].payload.minimumGeneration, 12, 'the physical launch counter is a reservation floor, not model-owner identity');
  assert.equal(result.launchPlan.generation, 141);
  assert.equal(session._modelProcessGeneration, 0, 'preparing a target never rewrites source ownership');
});

test('the real target factory refuses missing canonical model generation despite a generic launch counter', async () => {
  const sessionId = 'lead-model-generation-unknown';
  const session = leadTransitionSession(sessionId, { _claudeSessionId: 'lead-source-thread', _modelProcessGeneration: undefined });
  const ownerOp = sequenceOwnerOp(141);
  const harness = loadPrepareLeadTransitionTargetPlan({ sessions: new Map([[sessionId, session]]), ownerOp });
  const result = await harness.fn({ sessionId, source: { processGeneration: 12, providerThreadId: 'lead-source-thread' }, target: { modelId: 'opus' } });
  assert.equal(result.ok, false, 'generic launch generation cannot grant a model action');
  assert.equal(ownerOp.calls.length, 0);
  assert.equal(harness.readPoolCalls.length, 0);
  assert.equal(harness.prepareCalls.length, 0);
});

// Await a HELD planner gate only while the pending preparation is still running: an early
// completion/rejection surfaces immediately instead of waiting for a boundary the guard never
// reaches, and the caller always releases the gate in `finally`.
async function awaitHeldGate(gate, pending) {
  const raced = await Promise.race([
    pending.then((value) => ({ settled: value }), (error) => ({ rejected: error })),
    gate.promise.then(() => ({ entered: true })),
  ]);
  assert.equal(raced.entered, true, `the held planner boundary must be reached: ${JSON.stringify(raced)}`);
}

test('the real target factory fences the physical launch counter even when a larger lifecycle floor masks it', async () => {
  const sessionId = 'lead-model-masked-physical';
  const session = leadTransitionSession(sessionId, { _terminalLifecycleCounter: 100 });
  const sessions = new Map([[sessionId, session]]);
  const metadataEntered = deferredGate();
  const metadataRelease = deferredGate();
  const ownerOp = sequenceOwnerOp(141);
  const harness = loadPrepareLeadTransitionTargetPlan({ sessions, ownerOp,
    metadataHook: async () => { metadataEntered.resolve(); await metadataRelease.promise; return { resolved: null }; } });
  const pending = harness.fn({ sessionId, source: { processGeneration: 12, providerThreadId: 'lead-source-thread' } });
  pending.catch(() => {});
  let result;
  try {
    await awaitHeldGate(metadataEntered, pending);
    // The reservation floor is max(canonical 12, launch 12, lifecycle 100) = 100 either way, so only
    // a fence that keeps the launch counter SEPARATELY can see this move.
    session._launchPlanGeneration = 13;
    metadataRelease.resolve();
    result = await pending;
  } finally { metadataRelease.resolve(); }
  assert.equal(result.ok, false, 'a masked physical counter move must not produce a target');
  assert.equal(result.reason, 'lead_source_generation_changed');
  assert.equal(harness.prepareCalls.length, 0, 'nothing is planned under a superseded source');
});

for (const [label, mutate] of [
  ['PTY adapter', (session) => { session.ptyProcess = { pid: 4242 }; }],
  ['raw execution recipe', (session) => { session._modelExecutionRecipe = { version: 1, ctmSessionId: session.id,
    processGeneration: 12, harness: 'claude-code', providerThreadId: 'lead-source-thread', routeId: null,
    wireModelId: null, profileFingerprint: null, factsRevision: null, transitionId: null }; }],
]) {
  test(`the real target factory refuses a same-tuple ${label} replacement across the warm-input await`, async () => {
    const sessionId = `lead-model-object-drift-${label.replace(/[^a-z]+/gi, '-').toLowerCase()}`;
    const session = leadTransitionCodexSession(sessionId);
    const sessions = new Map([[sessionId, session]]);
    const warmEntered = deferredGate();
    const warmRelease = deferredGate();
    const harness = loadPrepareLeadTransitionTargetPlan({ sessions, agentType: 'codex',
      warmInputHook: async () => { warmEntered.resolve(); await warmRelease.promise; return {}; } });
    const pending = harness.fn({ sessionId, source: { processGeneration: 12, providerThreadId: 'lead-source-thread' } });
    pending.catch(() => {});
    let result;
    try {
      await awaitHeldGate(warmEntered, pending);
      // The SAME session object keeps the same canonical tuple; ONLY the named reference is replaced.
      mutate(session);
      warmRelease.resolve();
      result = await pending;
    } finally { warmRelease.resolve(); }
    assert.equal(result.ok, false, `a same-tuple ${label} replacement must not produce a target`);
    assert.equal(result.reason, 'lead_source_generation_changed');
    assert.equal(harness.prepareCalls.length, 0, 'the coordinator is never entered for a replaced source');
  });
}

test('a refused target reservation reads no metadata and prepares nothing', async () => {
  const sessionId = 'lead-transition-refused';
  const session = leadTransitionSession(sessionId, { _modelProcessGeneration: 5, _launchPlanGeneration: 5 });
  const ownerOp = {
    calls: [],
    op: async (operation, payload) => {
      ownerOp.calls.push({ operation, payload });
      throw Object.assign(new Error('owner gone'), { code: 'ECONNRESET' });
    },
  };
  const harness = loadPrepareLeadTransitionTargetPlan({ sessions: new Map([[sessionId, session]]), ownerOp });

  const result = await harness.fn({ sessionId, source: { processGeneration: 5, providerThreadId: 'lead-source-thread' } });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'lead_target_generation_unavailable');
  assert.equal(ownerOp.calls.length, 1);
  assert.equal(ownerOp.calls[0].payload.minimumGeneration, 5, 'the reservation is still attempted at the source floor');
  assert.equal(harness.readPoolCalls.length, 0, 'a refused reservation reads no launch metadata');
  assert.equal(harness.prepareCalls.length, 0, 'a refused reservation prepares nothing');
  assert.deepEqual(harness.notedPlans, []);
  assert.equal(session._launchPlanGeneration, 5, 'the source generation is untouched by a refused target');
});

test('a source lifetime that moves -- or a caller that aborts -- while target preparation awaits is refused', async () => {
  const sessionId = 'lead-transition-moved';
  const sourceGeneration = 12;

  // (1) the session OBJECT is replaced while the allocation awaits.
  {
    const session = leadTransitionSession(sessionId);
    const sessions = new Map([[sessionId, session]]);
    const entered = deferredGate();
    const release = deferredGate();
    const ownerOp = {
      calls: [],
      op: async (operation, payload) => {
        ownerOp.calls.push({ operation, payload });
        entered.resolve();
        await release.promise;
        return { generation: 141 };
      },
    };
    const harness = loadPrepareLeadTransitionTargetPlan({ sessions, ownerOp });
    const pending = harness.fn({ sessionId, source: { processGeneration: sourceGeneration, providerThreadId: 'lead-source-thread' } });
    pending.catch(() => {});
    let result;
    try {
      await awaitHeldGate(entered, pending);
      sessions.set(sessionId, { ...leadTransitionSession(sessionId) });
      release.resolve();
      result = await pending;
    } finally { release.resolve(); }
    assert.equal(result.ok, false, 'a replaced lifetime must not produce a successful target');
    // The lifetime moved before the caller even held a reservation, so the coordinator/runtime
    // pair refuses it as an unavailable target reservation rather than as a moved source.
    assert.equal(result.reason, 'lead_target_generation_unavailable');
    assert.equal(harness.readPoolCalls.length, 0, 'nothing is read under a superseded reservation');
    assert.equal(harness.prepareCalls.length, 0, 'nothing is planned under a superseded reservation');
    assert.equal(ownerOp.calls.length, 1);
  }

  // (2) the caller aborts while the allocation awaits.
  {
    const session = leadTransitionSession(sessionId);
    const sessions = new Map([[sessionId, session]]);
    const entered = deferredGate();
    const release = deferredGate();
    const controller = new AbortController();
    const ownerOp = {
      calls: [],
      op: async (operation, payload) => {
        ownerOp.calls.push({ operation, payload });
        entered.resolve();
        await release.promise;
        return { generation: 141 };
      },
    };
    const harness = loadPrepareLeadTransitionTargetPlan({ sessions, ownerOp });
    const pending = harness.fn({ sessionId, source: { processGeneration: sourceGeneration, providerThreadId: 'lead-source-thread' }, signal: controller.signal });
    pending.catch(() => {});
    let result;
    try {
      await awaitHeldGate(entered, pending);
      controller.abort();
      release.resolve();
      result = await pending;
    } finally { release.resolve(); }
    assert.equal(result.ok, false, 'an aborted caller must not produce a successful target');
    assert.equal(result.reason, 'lead_source_generation_changed');
    assert.equal(harness.readPoolCalls.length, 0);
    assert.equal(harness.prepareCalls.length, 0);
    assert.equal(ownerOp.calls.length, 1, 'the reservation was already consumed; it is not re-minted');
  }

  // (3) the source generation moves in place while the metadata read awaits.
  {
    const session = leadTransitionSession(sessionId);
    const sessions = new Map([[sessionId, session]]);
    const metadataEntered = deferredGate();
    const metadataRelease = deferredGate();
    const ownerOp = sequenceOwnerOp(141);
    const harness = loadPrepareLeadTransitionTargetPlan({
      sessions,
      ownerOp,
      metadataHook: async () => { metadataEntered.resolve(); await metadataRelease.promise; return { resolved: null }; },
    });
    const pending = harness.fn({ sessionId, source: { processGeneration: sourceGeneration, providerThreadId: 'lead-source-thread' } });
    pending.catch(() => {});
    let result;
    try {
      await awaitHeldGate(metadataEntered, pending);
      session._launchPlanGeneration = 99;
      metadataRelease.resolve();
      result = await pending;
    } finally { metadataRelease.resolve(); }
    assert.equal(result.ok, false, 'a source generation that moved in place must not produce a successful target');
    assert.equal(result.reason, 'lead_source_generation_changed');
    assert.equal(harness.prepareCalls.length, 0, 'the planner is never reached once the source moved');
    assert.equal(ownerOp.calls.length, 1);
  }

  // (4) the lifetime is replaced while the warm-input read awaits.
  {
    const session = leadTransitionCodexSession(sessionId);
    const sessions = new Map([[sessionId, session]]);
    const warmEntered = deferredGate();
    const warmRelease = deferredGate();
    const harness = loadPrepareLeadTransitionTargetPlan({
      sessions, agentType: 'codex',
      warmInputHook: async () => { warmEntered.resolve(); await warmRelease.promise; return {}; },
    });
    const pending = harness.fn({ sessionId, source: { processGeneration: sourceGeneration, providerThreadId: 'lead-source-thread' } });
    pending.catch(() => {});
    let result;
    try {
      await awaitHeldGate(warmEntered, pending);
      sessions.set(sessionId, { ...leadTransitionCodexSession(sessionId) });
      warmRelease.resolve();
      result = await pending;
    } finally { warmRelease.resolve(); }
    assert.equal(result.ok, false, 'a lifetime replaced during the warm-input read must not produce a successful target');
    assert.equal(result.reason, 'lead_source_generation_changed');
    assert.equal(session._launchPlanGeneration, sourceGeneration, 'the abandoned source keeps its own generation');
  }

  // (5) the lifetime is replaced while the PLANNER awaits: the plan is already computed and must
  // still not be handed back as a successful target.
  {
    const session = leadTransitionSession(sessionId);
    const sessions = new Map([[sessionId, session]]);
    const planEntered = deferredGate();
    const planRelease = deferredGate();
    const harness = loadPrepareLeadTransitionTargetPlan({
      sessions,
      planHook: async () => {
        planEntered.resolve();
        await planRelease.promise;
        return { agentType: 'claude', args: [], cwd: '/tmp', projectEnv: {}, resume: {}, blockReason: null };
      },
    });
    const pending = harness.fn({ sessionId, source: { processGeneration: sourceGeneration, providerThreadId: 'lead-source-thread' } });
    pending.catch(() => {});
    let result;
    try {
      await awaitHeldGate(planEntered, pending);
      sessions.set(sessionId, { ...leadTransitionSession(sessionId) });
      planRelease.resolve();
      result = await pending;
    } finally { planRelease.resolve(); }
    assert.equal(result.ok, false, 'a lifetime replaced during the planner await must not produce a successful target');
    assert.equal(result.reason, 'lead_source_generation_changed');
    assert.deepEqual(harness.notedPlans, [], 'an abandoned plan is never published as ready');
  }

  // Consumed numbers are verified by ALLOCATION, not by time: the next target preparation for the
  // same source continues the durable sequence instead of re-minting the spent generation.
  {
    const session = leadTransitionSession(sessionId);
    const ownerOp = sequenceOwnerOp(141);
    const harness = loadPrepareLeadTransitionTargetPlan({ sessions: new Map([[sessionId, session]]), ownerOp });
    const first = await harness.fn({ sessionId, source: { processGeneration: sourceGeneration, providerThreadId: 'lead-source-thread' } });
    assert.equal(first.generation, 141);
    const second = await harness.fn({ sessionId, source: { processGeneration: sourceGeneration, providerThreadId: 'lead-source-thread' } });
    assert.equal(second.ok, true, JSON.stringify({ second }));
    assert.equal(second.generation, 142, 'the next target preparation continues the durable sequence');
    assert.equal(ownerOp.calls.length, 2);
  }
});

// -------------------------------------------------------------------------------------------
// The REAL target
// planner over the REAL server wiring. The canonical SOURCE thread keyed into the metadata read and
// the private `claudeResumeThreadId` spec field are both produced here, after the canonical owner
// proof -- and the produced plan is refused unless its argv AND its resume metadata still name that
// same thread, and agree about having one at all.
// -------------------------------------------------------------------------------------------
const CANONICAL_CLAUDE_THREAD = '5e55b4c0-5e55-4b89-87e5-fabb4a03faa9';
const OTHER_CLAUDE_THREAD = '99999999-8888-7777-6666-555555555555';

test('the real target planner keys metadata by the canonical owner, passes the private resume field and skips the warm-plan cache', async () => {
  const sessionId = 'lead-claude-canonical';
  // The RECORDED startup argv is an original `--session-id` launch: it has no `--resume` at all, so
  // the planner cannot borrow an argv selector for its metadata key.
  const session = leadTransitionSession(sessionId, {
    args: ['--session-id', CANONICAL_CLAUDE_THREAD, 'the original task'],
    _claudeSessionId: CANONICAL_CLAUDE_THREAD,
  });
  const ownerOp = sequenceOwnerOp(141);
  // A FAITHFUL plan: the REAL production normalizer turns the recorded `--session-id` startup argv
  // into `--resume <canonical>` first, and the metadata is derived from that same normalized argv --
  // so the guard below sees exactly the pair lib/launch-plan-worker.js produces for this private
  // field. Nothing here fakes a conversion the worker would not perform.
  const harness = loadPrepareLeadTransitionTargetPlan({
    sessions: new Map([[sessionId, session]]), ownerOp,
    planHook: async (spec) => {
      const normalized = launchModelOverride.ensureClaudeResumeTarget(spec.args, spec.claudeResumeThreadId);
      assert.equal(normalized.ok, true, JSON.stringify(normalized));
      return {
        agentType: 'claude',
        args: normalized.args,
        cwd: spec.cwd,
        projectEnv: {},
        resume: { sessionId: spec.claudeResumeThreadId, providerResumeId: spec.claudeResumeThreadId },
        blockReason: null,
      };
    },
  });

  const result = await harness.fn({ sessionId, source: { processGeneration: 12, providerThreadId: CANONICAL_CLAUDE_THREAD }, target: { modelId: 'opus' } });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(harness.readPoolCalls.length, 1);
  assert.equal(harness.readPoolCalls[0].payload.resumeId, CANONICAL_CLAUDE_THREAD,
    'the metadata read is keyed by the canonical source owner, never by the recorded argv');
  assert.equal(harness.prepareCalls.length, 1);
  assert.equal(harness.prepareCalls[0].claudeResumeThreadId, CANONICAL_CLAUDE_THREAD,
    'the private canonical thread rides the coordinator spec');
  assert.equal(harness.prepareCalls[0].warmPlanInputs, null, 'the Claude branch opts out of the warm-plan cache');
  assert.equal(harness.warmInputCalls.length, 0, 'and gathers no warm-plan inputs at all');
  assert.equal(session._launchPlanGeneration, 12, 'the source generation is never rewritten');
});

test('a submitted source thread that is not the canonical owner refuses before any reservation', async () => {
  const sessionId = 'lead-claude-wrong-owner';
  const session = leadTransitionSession(sessionId, { _claudeSessionId: CANONICAL_CLAUDE_THREAD });
  const ownerOp = sequenceOwnerOp(141);
  const harness = loadPrepareLeadTransitionTargetPlan({ sessions: new Map([[sessionId, session]]), ownerOp });

  const result = await harness.fn({ sessionId, source: { processGeneration: 12, providerThreadId: OTHER_CLAUDE_THREAD }, target: { modelId: 'opus' } });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'lead_source_generation_changed');
  assert.equal(ownerOp.calls.length, 0, 'a wrong-owner source reserves no generation');
  assert.deepEqual(harness.readPoolCalls, [], 'and reads no metadata');
  assert.deepEqual(harness.prepareCalls, []);
  assert.deepEqual(harness.notedPlans, []);
});

for (const [label, plan] of [
  ['a plan resumed on ANOTHER thread in argv and metadata',
    { args: ['--resume', OTHER_CLAUDE_THREAD], resume: { sessionId: OTHER_CLAUDE_THREAD } }],
  ['an argv that names the canonical thread while its metadata names another',
    { args: ['--resume', CANONICAL_CLAUDE_THREAD], resume: { sessionId: OTHER_CLAUDE_THREAD } }],
]) {
  test(`${label} is refused before publication`, async () => {
    const sessionId = `lead-claude-reresolved-${label.replace(/[^a-z]+/gi, '-').toLowerCase()}`;
    const session = leadTransitionSession(sessionId, { _claudeSessionId: CANONICAL_CLAUDE_THREAD });
    const harness = loadPrepareLeadTransitionTargetPlan({
      sessions: new Map([[sessionId, session]]), ownerOp: sequenceOwnerOp(141),
      planHook: async () => ({ agentType: 'claude', args: plan.args, cwd: '/tmp', projectEnv: {},
        resume: plan.resume, blockReason: null }),
    });
    const result = await harness.fn({ sessionId, source: { processGeneration: 12, providerThreadId: CANONICAL_CLAUDE_THREAD }, target: { modelId: 'opus' } });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.reason, 'lead_target_resume_changed');
    assert.deepEqual(harness.notedPlans, [], 'an abandoned plan is never published as ready');
  });
}

test('an argv and metadata that disagree about HAVING a resume target are refused, while both-absent stays a fresh plan', async () => {
  const sessionId = 'lead-claude-inconsistent-resume';
  const session = leadTransitionSession(sessionId, { _claudeSessionId: CANONICAL_CLAUDE_THREAD });
  for (const [label, plan] of [
    ['argv only', { args: ['--resume', CANONICAL_CLAUDE_THREAD], resume: null }],
    ['metadata only', { args: ['--session-id', CANONICAL_CLAUDE_THREAD], resume: { sessionId: CANONICAL_CLAUDE_THREAD } }],
  ]) {
    const harness = loadPrepareLeadTransitionTargetPlan({
      sessions: new Map([[sessionId, session]]), ownerOp: sequenceOwnerOp(141),
      planHook: async () => ({ agentType: 'claude', args: plan.args, cwd: '/tmp', projectEnv: {},
        resume: plan.resume, blockReason: null }),
    });
    const result = await harness.fn({ sessionId, source: { processGeneration: 12, providerThreadId: CANONICAL_CLAUDE_THREAD }, target: { modelId: 'opus' } });
    assert.equal(result.ok, false, label);
    assert.equal(result.reason, 'lead_target_resume_inconsistent', label);
    assert.deepEqual(harness.notedPlans, [], label);
  }
  // The legitimate native no-history plan: neither side names a resume target at all.
  const harness = loadPrepareLeadTransitionTargetPlan({
    sessions: new Map([[sessionId, session]]), ownerOp: sequenceOwnerOp(141),
    planHook: async () => ({ agentType: 'claude', args: ['--session-id', CANONICAL_CLAUDE_THREAD], cwd: '/tmp',
      projectEnv: {}, resume: null, blockReason: null }),
  });
  const fresh = await harness.fn({ sessionId, source: { processGeneration: 12, providerThreadId: CANONICAL_CLAUDE_THREAD, historyMode: 'none' }, target: { modelId: 'opus' } });
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
});

// A coordinator that produced a plan for ANOTHER harness (or a plan that does not name its harness)
// is refused before the plan is noted, published or parked. `project-config.js`'s applyToSpec may
// substitute the live `cmd`, so the produced plan's own agentType is what has to be checked -- the
// argv/metadata pair below is deliberately consistent and canonical, so only the harness can refuse it.
test('a plan produced for another harness (or with no agentType) is refused as lead_target_harness_changed', async () => {
  const sessionId = 'lead-claude-other-harness';
  const session = leadTransitionSession(sessionId, { _claudeSessionId: CANONICAL_CLAUDE_THREAD });
  for (const [label, planAgentType] of [['a Codex plan', 'codex'], ['a plan with no agentType at all', undefined]]) {
    const harness = loadPrepareLeadTransitionTargetPlan({
      sessions: new Map([[sessionId, session]]), ownerOp: sequenceOwnerOp(141),
      planHook: async () => ({ agentType: planAgentType, args: ['--resume', CANONICAL_CLAUDE_THREAD], cwd: '/tmp',
        projectEnv: {}, resume: { sessionId: CANONICAL_CLAUDE_THREAD }, blockReason: null }),
    });
    const result = await harness.fn({ sessionId, source: { processGeneration: 12, providerThreadId: CANONICAL_CLAUDE_THREAD }, target: { modelId: 'opus' } });
    assert.equal(result.ok, false, label);
    assert.equal(result.reason, 'lead_target_harness_changed', label);
    assert.deepEqual(harness.notedPlans, [], label);
    assert.equal(session._launchPlanGeneration, 12, `${label}: no target generation is published on the source`);
  }
});

// -------------------------------------------------------------------------------------------
// The ACTUAL
// prepareLaunchPlan against a temp fake Claude executable and a SYNTHETIC native transcript. The
// private spec field is the only thing that turns a recorded startup argv into an exact
// `--resume <canonical>`; every other caller is untouched.
// -------------------------------------------------------------------------------------------
function makeFakeClaudeBinary(dir) {
  const binPath = path.join(dir, 'claude');
  fs.writeFileSync(binPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return binPath;
}

// Synthetic native transcript at `<home>/.claude/projects/<encoded-cwd>/<id>.jsonl` -- the shape the
// native preflight resolves directly (the CTM DB row's `jsonl_path` is handed to it too).
// `<config-dir>/projects/<encoded-cwd>/<id>.jsonl` is where the native CLI puts the transcript, and
// the metadata row names that SAME real file -- never a synthetic path the preflight would have to
// recover from by scanning the whole home directory. `configDir` is the Claude config DIR itself
// (`~/.claude`, or whatever `CLAUDE_CONFIG_DIR` points at), not the home directory above it.
function claudeTranscriptPathIn(configDir, sessionId, cwd) {
  return path.join(configDir, 'projects', String(cwd).replace(/[^A-Za-z0-9]/g, '-'), `${sessionId}.jsonl`);
}

// Realistic native records: the fields the installed CLI actually writes (a stable uuid chain, the
// owning sessionId/cwd, a timestamp) plus the assistant turn's model/stop_reason -- not bare
// role/content pairs, so a reader that keys off those fields is exercised rather than forgiven.
function writeClaudeTranscriptIn(configDir, sessionId, cwd) {
  const filePath = claudeTranscriptPathIn(configDir, sessionId, cwd);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const userUuid = '3f0c2b7a-1111-4a2b-8c3d-000000000001';
  const assistantUuid = '3f0c2b7a-1111-4a2b-8c3d-000000000002';
  const rows = [
    { type: 'user', uuid: userUuid, parentUuid: null, sessionId, cwd, timestamp: '2026-10-24T10:00:00.000Z',
      isSidechain: false, userType: 'external', version: '2.1.310',
      message: { role: 'user', content: 'build the thing' } },
    { type: 'assistant', uuid: assistantUuid, parentUuid: userUuid, sessionId, cwd, timestamp: '2026-10-24T10:00:01.000Z',
      isSidechain: false, userType: 'external', version: '2.1.310',
      message: { id: 'msg_fixture_01', role: 'assistant', model: 'claude-opus-4-1', stop_reason: 'end_turn',
        content: 'done' } },
  ];
  fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  return filePath;
}

function writeClaudeTranscript(homeDir, sessionId, cwd) {
  return writeClaudeTranscriptIn(path.join(homeDir, '.claude'), sessionId, cwd);
}

function claudeTranscriptMetadata(dir, sessionId, cwd = dir) {
  return { resumeAgent: {
    jsonl_path: claudeTranscriptPathIn(path.join(dir, '.claude'), sessionId, cwd), agent_session_id: sessionId } };
}

// The resume preflight resolves the agent CLI for itself (lib/agent-cli-cache isAgentCliAvailable),
// so the temp fake `claude` has to be discoverable on THIS spec's env.PATH. Host state -- the host
// PATH and its persisted agent-cli-cache -- must never decide whether the fixture's target is viable.
function claudeLaunchEnv(dir) {
  return { HOME: dir, PATH: `${dir}${path.delimiter}${process.env.PATH || ''}` };
}

test('actual prepareLaunchPlan resumes the canonical thread for a recorded --session-id source and never replays its prompt', async () => {
  const dir = makeTempDir();
  try {
    const canonical = CANONICAL_CLAUDE_THREAD;
    writeClaudeTranscript(dir, canonical, dir);
    // The recorded source argv: an original startup selector, real execution options, and an option
    // whose own OPERAND spells `--resume`.
    const argv = ['--permission-mode', 'plan', '--settings', '/tmp/s.json', '--mcp-config', '/tmp/m.json',
      '--model', 'opus', '--effort', 'high', '--append-system-prompt', '--resume', '--session-id', canonical, 'the original task'];
    const plan = await launchPlanWorker.prepareLaunchPlan({
      cmd: makeFakeClaudeBinary(dir), args: argv, cwd: dir, homeDir: dir, env: claudeLaunchEnv(dir),
      sessionId: 'claude-resume-target', claudeResumeThreadId: canonical, mcpProfile: 'full',
      skipProjectConfig: true, skipSkillRepair: true,
      launchMetadata: claudeTranscriptMetadata(dir, canonical),
      probeMcpGateway: async () => true, probeMemdaMcp: async () => true,
    });
    assert.equal(plan.args[0], '--resume', 'the canonical resume leads the produced argv');
    assert.equal(plan.args[1], canonical);
    assert.deepEqual(plan.args.slice(2), ['--permission-mode', 'plan', '--settings', '/tmp/s.json',
      '--mcp-config', '/tmp/m.json', '--model', 'opus', '--effort', 'high',
      '--append-system-prompt', '--resume'],
    'every preserved option keeps its token and its operand boundary');
    assert.equal(plan.args.includes('the original task'), false, 'the original positional prompt is never replayed');
    assert.equal(sessionHistory.extractResumeTarget('claude', plan.args).sessionId, canonical,
      'the EXISTING argv reader resolves the canonical thread from the produced argv');
    assert.equal(plan.resume.sessionId, canonical);
    assert.equal(plan.resume.preflight.ok, true, JSON.stringify(plan.resume.preflight));
    assert.equal(plan.blockReason, null, JSON.stringify(plan.blockReason));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// The native classification must read the CONFIG ROOT the launch will actually use
// (`env.CLAUDE_CONFIG_DIR`), not `env.HOME` and not a stored `jsonl_path` that the DB row never got.
// The recorded transcript exists ONLY in the intended config root, so a lookup pointed at the wrong
// root finds nothing and the launch stays a fresh `--session-id` start.
test('the native classification resolves the transcript through env.CLAUDE_CONFIG_DIR, not env.HOME or a stored jsonl_path', async () => {
  const dir = makeTempDir();
  const cfgRoot = path.join(dir, 'cfg-root');
  const otherHome = path.join(dir, 'other-home');
  try {
    const canonical = CANONICAL_CLAUDE_THREAD;
    writeClaudeTranscriptIn(cfgRoot, canonical, dir);
    assert.equal(fs.existsSync(path.join(otherHome, '.claude')), false,
      'env.HOME holds no plausible fallback root for this case');
    const plan = await launchPlanWorker.prepareLaunchPlan({
      cmd: makeFakeClaudeBinary(dir),
      args: ['--session-id', canonical, '--permission-mode', 'plan', 'the original task'],
      cwd: dir, homeDir: dir,
      env: { HOME: otherHome, CLAUDE_CONFIG_DIR: cfgRoot, PATH: `${dir}${path.delimiter}${process.env.PATH || ''}` },
      sessionId: 'claude-config-root', claudeResumeThreadId: canonical, mcpProfile: 'full',
      skipProjectConfig: true, skipSkillRepair: true,
      // The DB row exists but carries no `jsonl_path`: the config-root scan is the only reader left.
      launchMetadata: { resumeAgent: { agent_session_id: canonical, project_path: dir, cwd: dir } },
      probeMcpGateway: async () => true, probeMemdaMcp: async () => true,
    });
    assert.deepEqual(plan.args, ['--resume', canonical, '--permission-mode', 'plan'],
      'the config-root source normalizes to the exact canonical resume and keeps its option operand');
    assert.equal(plan.resume.sessionId, canonical);
    assert.equal(plan.resume.preflight.ok, true, JSON.stringify(plan.resume.preflight));
    assert.equal(plan.blockReason, null, JSON.stringify(plan.blockReason));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// The project config's `cmd` can rewrite this launch to another harness, and the Codex-specific
// MCP/profile preparation runs before any plan exists -- so the private Claude model-target field has
// to refuse the moment CLI resolution reports a non-Claude harness. The spy is scoped to this test and
// restored in `finally`; it delegates to the real function, so a leaked Codex preparation would also
// show up as a call, not merely as a skipped assertion.
test('a private Claude target rewritten to Codex refuses as launch_claude_target_harness_changed with zero Codex preparation', async () => {
  const dir = makeTempDir();
  const codexLaunchHealth = require('../lib/codex-launch-health');
  const originalPrepareCodexLaunch = codexLaunchHealth.prepareCodexLaunch;
  const codexPreparations = [];
  codexLaunchHealth.prepareCodexLaunch = function spy(...callArgs) {
    codexPreparations.push(callArgs);
    return originalPrepareCodexLaunch.apply(this, callArgs);
  };
  try {
    const canonical = CANONICAL_CLAUDE_THREAD;
    writeClaudeTranscript(dir, canonical, dir);
    // The REAL project config the worker reads from the launch cwd: it rewrites the Claude cmd to the
    // temp fake Codex binary (an explicit path, so CLI resolution never consults the host).
    fs.writeFileSync(path.join(dir, '.ctm.json'), JSON.stringify({ cmd: makeFakeCodexBinary(dir) }));
    const spec = () => ({
      cmd: makeFakeClaudeBinary(dir), args: ['--session-id', canonical, '--permission-mode', 'plan'],
      cwd: dir, homeDir: dir, env: claudeLaunchEnv(dir),
      sessionId: 'claude-rewritten-harness', claudeResumeThreadId: canonical, mcpProfile: 'full',
      skipSkillRepair: true, launchMetadata: claudeTranscriptMetadata(dir, canonical),
      probeMcpGateway: async () => true, probeMemdaMcp: async () => true,
    });
    // control: a repo-local `cmd` is code execution, so a checkout that is not
    // trusted while ENFORCEMENT IS ON has its `.ctm.json` ignored — the launch stays Claude and is
    // not refused. This is the same repo, same file, same call; only the trust settings differ.
    trustedRepos.configure({
      getSetting: (key, fallback) => {
        if (key === trustedRepos.ENFORCE_KEY) return true;
        if (key === trustedRepos.SETTING_KEY) return [];
        return fallback;
      },
    });
    const untrusted = await launchPlanWorker.prepareLaunchPlan(spec());
    assert.equal(untrusted.resume.sessionId, canonical,
      'an untrusted checkout cannot rewrite this launch to another harness');
    assert.deepEqual(codexPreparations, [], 'and no Codex preparation ran for it either');
    // Trusted, the config applies and the Claude target refuses before anything is prepared.
    trustedRepos.configure({
      getSetting: (key, fallback) => {
        if (key === trustedRepos.ENFORCE_KEY) return true;
        if (key === trustedRepos.SETTING_KEY) return [fs.realpathSync(dir)];
        return fallback;
      },
    });
    await assert.rejects(() => launchPlanWorker.prepareLaunchPlan(spec()),
      (error) => error.code === 'launch_claude_target_harness_changed');
    assert.deepEqual(codexPreparations, [],
      'no Codex MCP/config preparation ran for the refused Claude target');
  } finally {
    trustedRepos._reset();
    codexLaunchHealth.prepareCodexLaunch = originalPrepareCodexLaunch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the private field leaves an ordinary Claude launch unchanged, and the canonical owner wins over an older recorded startup selector', async () => {
  const dir = makeTempDir();
  try {
    const canonical = CANONICAL_CLAUDE_THREAD;
    const staleStartup = '11111111-2222-3333-4444-555555555555';
    writeClaudeTranscript(dir, canonical, dir);
    const ordinaryArgv = ['--session-id', canonical, 'a task'];
    const ordinary = await launchPlanWorker.prepareLaunchPlan({
      cmd: makeFakeClaudeBinary(dir), args: ordinaryArgv, cwd: dir, homeDir: dir, env: { HOME: dir },
      sessionId: 'claude-ordinary', mcpProfile: 'full', skipProjectConfig: true, skipSkillRepair: true,
      probeMcpGateway: async () => true, probeMemdaMcp: async () => true,
    });
    assert.deepEqual(ordinary.args, ordinaryArgv, 'without the private field nothing is normalized');
    assert.equal(ordinary.resume, null, 'and no resume target is invented');
    // A source whose recorded startup argv names an OLDER thread: the canonical owner is the authority.
    const stale = await launchPlanWorker.prepareLaunchPlan({
      cmd: makeFakeClaudeBinary(dir), args: ['--session-id', staleStartup, '--name', 'old name', 'a task'],
      cwd: dir, homeDir: dir, env: { HOME: dir }, sessionId: 'claude-stale', claudeResumeThreadId: canonical,
      mcpProfile: 'full', skipProjectConfig: true, skipSkillRepair: true,
      launchMetadata: claudeTranscriptMetadata(dir, canonical),
      probeMcpGateway: async () => true, probeMemdaMcp: async () => true,
    });
    assert.deepEqual(stale.args, ['--resume', canonical, '--name', 'old name']);
    assert.equal(stale.resume.sessionId, canonical);
    assert.equal(stale.args.includes(staleStartup), false, 'no stale startup selector is preserved');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a proven no-history source keeps the existing fresh launch, and a malformed private id refuses', async () => {
  const dir = makeTempDir();
  try {
    const canonical = CANONICAL_CLAUDE_THREAD;
    // (1) no transcript at all, and (2) a metadata-only stub: both stay a fresh launch (the installed
    // CLI answers "No conversation found" for a forced resume of a stub).
    for (const [label, rows] of [['absent', null], ['stub', [{ type: 'file-history-snapshot', snapshot: {} }]]]) {
      if (rows) {
        writeClaudeTranscript(dir, canonical, dir);
        fs.writeFileSync(path.join(dir, '.claude', 'projects', String(dir).replace(/[^A-Za-z0-9]/g, '-'), `${canonical}.jsonl`),
          rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
      }
      const argv = ['--session-id', canonical, 'a task'];
      const plan = await launchPlanWorker.prepareLaunchPlan({
        cmd: makeFakeClaudeBinary(dir), args: argv, cwd: dir, homeDir: dir, env: { HOME: dir },
        sessionId: `claude-no-history-${label}`, claudeResumeThreadId: canonical, mcpProfile: 'full',
        skipProjectConfig: true, skipSkillRepair: true,
        launchMetadata: claudeTranscriptMetadata(dir, canonical),
        probeMcpGateway: async () => true, probeMemdaMcp: async () => true,
      });
      assert.deepEqual(plan.args, argv, `${label}: a no-history source is never forced onto --resume`);
      assert.equal(plan.resume, null, label);
    }
    // A malformed private id refuses outright instead of launching something adjacent.
    await assert.rejects(() => launchPlanWorker.prepareLaunchPlan({
      cmd: makeFakeClaudeBinary(dir), args: ['--session-id', canonical], cwd: dir, homeDir: dir, env: { HOME: dir },
      sessionId: 'claude-malformed', claudeResumeThreadId: 'not-a-uuid', mcpProfile: 'full',
      skipProjectConfig: true, skipSkillRepair: true,
      probeMcpGateway: async () => true, probeMemdaMcp: async () => true,
    }), (error) => error.code === 'launch_claude_resume_target_invalid');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

