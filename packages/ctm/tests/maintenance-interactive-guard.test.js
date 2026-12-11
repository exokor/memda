// Regression tests for the typing-latency fix: heavy maintenance jobs must not
// run their synchronous DB scans while the user is actively typing (the measured
// cause of per-keystroke event-loop blocks), and session-metadata-sync must load
// only a bounded batch per run instead of every agent_sessions row.
//
// The metadata job's read decision
// now runs on the read-pool worker (`readSessionMetadataBatchOffThread`). These tests therefore
// assert the BOUND (LIMIT) and the off-main boundary, not a synchronous fallback — the job never
// reads the main handle itself.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const { registerSessionJobs } = require('../lib/session-jobs');
const { Scheduler } = require('../lib/scheduler');

function baseDeps(overrides = {}) {
  return {
    dbModule: (() => {
      const handle = () => ({ prepare: () => ({ get: () => null, run: () => {}, all: () => [] }) });
      return { getDb: handle, getDomainDb: handle };
    })(),
    parseSessionFile: () => ({}),
    getAllSessionFilesAsync: async () => [],
    encodeProjectEntry: () => '', decodeProjectEntry: () => '',
    sessions: new Map(), broadcastSessionList: () => {},
    runAutoTitleGeneration: async () => {}, healStartupTaskSessionIds: () => {},
    sessionIntegrity: { runIntegrityCheck: () => ({}) },
    getAllSessionFiles: () => [], telemetry: { track: () => {} },
    syncCodingSessionModels: () => {},
    runIncrementalConversationImport: () => {}, backfillSessionMessages: () => {},
    // Past the 5-min startup-maintenance grace window so shouldRun reflects only
    // the interactive guard, not startup quieting.
    getServerStartedAt: () => Date.now() - 60 * 60 * 1000,
    ...overrides,
  };
}
const findJob = (scheduler, name) => scheduler._jobs.get(name);

test('interactive guard: heavy maintenance defers while the user is typing', () => {
  const scheduler = new Scheduler();
  registerSessionJobs(scheduler, baseDeps({ getLastUserInteractiveInputAt: () => Date.now() }));
  const job = findJob(scheduler, 'session-metadata-sync');
  assert.equal(job.descriptor.shouldRun(), false, 'should defer within the input window');
});

test('interactive guard: runs once typing pauses past the window', () => {
  const scheduler = new Scheduler();
  registerSessionJobs(scheduler, baseDeps({ getLastUserInteractiveInputAt: () => Date.now() - 5000 }));
  const job = findJob(scheduler, 'session-metadata-sync');
  assert.equal(job.descriptor.shouldRun(), true, 'should run ~5s after the last keystroke');
});

test('interactive guard: absent signal preserves prior behavior (runs)', () => {
  const scheduler = new Scheduler();
  registerSessionJobs(scheduler, baseDeps()); // no getLastUserInteractiveInputAt
  const job = findJob(scheduler, 'session-metadata-sync');
  assert.equal(job.descriptor.shouldRun(), true);
});

test('restore admission cannot bypass the fixed startup maintenance grace', () => {
  const scheduler = new Scheduler();
  registerSessionJobs(scheduler, baseDeps({
    canAdmitTierB: () => true,
    getServerStartedAt: () => Date.now() - 1000,
  }));
  assert.equal(findJob(scheduler, 'conversation-import').descriptor.shouldRun(), false);
});

test('model-sync observes native model state during the post-start grace (only a live restore defers it)', () => {
  // Regression: model-sync inherited _canRunStartupMaintenance, so the 5-min post-start /
  // post-restore grace window left every adopted/resumed session's model chip "Model
  // unavailable" (owner known, no observation health record → owner_unavailable) and
  // transcript appends unobserved. Native model observation is a live projection for active
  // sessions, not boot maintenance — and it runs off-thread by default.
  const scheduler = new Scheduler();
  registerSessionJobs(scheduler, baseDeps({
    canAdmitTierB: () => true,
    getServerStartedAt: () => Date.now(), // inside the 5-min startup maintenance grace
    isRestoreInProgress: () => false,
  }));
  assert.equal(findJob(scheduler, 'model-sync').descriptor.shouldRun(), true,
    'model-sync must run inside the post-start grace window');

  // A representative startup-maintenance job keeps its quiet window.
  assert.equal(findJob(scheduler, 'conversation-import').descriptor.shouldRun(), false,
    'conversation-import stays gated during the startup grace');

  // Only an in-progress restore defers the model observation.
  const restoring = new Scheduler();
  registerSessionJobs(restoring, baseDeps({
    canAdmitTierB: () => true,
    getServerStartedAt: () => Date.now(),
    isRestoreInProgress: () => true,
  }));
  assert.equal(findJob(restoring, 'model-sync').descriptor.shouldRun(), false,
    'model-sync defers while a restore is in progress');
});

// The two jobs that previously bypassed the guard entirely (approval-self-adapt
// had no shouldRun; memda-health-watchdog gated only on MEMDA_REPAIR_DISABLED) —
// both were caught running during the startup-quiet window and active typing,
// blocking the loop. They must now defer like the other heavy maintenance.
function guardedJobDeps(overrides = {}) {
  return baseDeps({
    approvalSelfAdapt: { runSelfAdaptMaintenance: () => ({ checked: 0 }) },
    approvalAiRefinement: {},
    memdaRepair: { onWatchdogTick: async () => ({ ticked: true }) },
    ...overrides,
  });
}

test('interactive guard: approval-self-adapt + memda-health-watchdog defer while typing', () => {
  const scheduler = new Scheduler();
  registerSessionJobs(scheduler, guardedJobDeps({ getLastUserInteractiveInputAt: () => Date.now() }));
  for (const name of ['approval-self-adapt', 'memda-health-watchdog']) {
    const job = findJob(scheduler, name);
    assert.ok(job, `${name} should be registered`);
    assert.equal(job.descriptor.shouldRun(), false, `${name} should defer within the input window`);
  }
});

test('interactive guard: approval-self-adapt + memda-health-watchdog run once typing pauses', () => {
  const scheduler = new Scheduler();
  registerSessionJobs(scheduler, guardedJobDeps({ getLastUserInteractiveInputAt: () => Date.now() - 5000 }));
  for (const name of ['approval-self-adapt', 'memda-health-watchdog']) {
    assert.equal(findJob(scheduler, name).descriptor.shouldRun(), true, `${name} should run ~5s after the last keystroke`);
  }
});

test('memda-health-watchdog still honors MEMDA_REPAIR_DISABLED on top of the guard', () => {
  process.env.MEMDA_REPAIR_DISABLED = '1';
  try {
    const scheduler = new Scheduler();
    registerSessionJobs(scheduler, guardedJobDeps()); // no typing signal → guard would allow
    assert.equal(findJob(scheduler, 'memda-health-watchdog').descriptor.shouldRun(), false, 'disabled flag wins');
  } finally {
    delete process.env.MEMDA_REPAIR_DISABLED;
  }
});

test('interactive guard: starvation cap forces a run after MAX_DEFER of continuous typing', async (t) => {
  process.env.CTM_MAINT_INTERACTIVE_DEFER_MS = '100000'; // treat input as always "recent"
  process.env.CTM_MAINT_INTERACTIVE_MAX_DEFER_MS = '10'; // tiny cap so the test is fast
  // The guard reads Date.now() (lib/session-jobs.js `_canRunStartupMaintenance`); drive that clock
  // instead of sleeping past the cap, so the verdict is the same on an idle and a loaded host.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    const scheduler = new Scheduler();
    registerSessionJobs(scheduler, baseDeps({ getLastUserInteractiveInputAt: () => Date.now() }));
    const job = findJob(scheduler, 'session-metadata-sync');
    assert.equal(job.descriptor.shouldRun(), false, 'first check defers and arms the window');
    t.mock.timers.tick(40); // past the 10ms cap
    assert.equal(job.descriptor.shouldRun(), true, 'cap forces a run so maintenance never starves');
  } finally {
    t.mock.timers.reset();
    delete process.env.CTM_MAINT_INTERACTIVE_DEFER_MS;
    delete process.env.CTM_MAINT_INTERACTIVE_MAX_DEFER_MS;
  }
});

test('session-metadata-sync cold sweep loads only a bounded batch per run and cycles via LIMIT/OFFSET', async () => {
  process.env.CTM_METADATA_SYNC_ROWS_PER_RUN = '2';
  process.env.CTM_METADATA_SYNC_COLD_SWEEP_TICKS = '1'; // exercise the cold sweep every tick
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE agent_sessions (
    agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT DEFAULT 'claude',
    jsonl_path TEXT DEFAULT '', file_size INTEGER DEFAULT 0, modified_at TEXT DEFAULT '',
    updated_at TEXT DEFAULT '', compact_bak_size INTEGER DEFAULT 0
  );`);
  const ins = db.prepare("INSERT INTO agent_sessions (agent_session_id, provider, jsonl_path) VALUES (?, 'claude', ?)");
  for (const id of ['a', 'b', 'c', 'd', 'e']) ins.run(id, `/nonexistent/${id}.jsonl`);
  const seen = [];
  try {
    const scheduler = new Scheduler();
    // The worker owns the LIMIT/OFFSET page; main only forwards offset/limit. The fake
    // worker emulates the real one (5 rows, LIMIT rows per page, short page wraps the cursor).
    registerSessionJobs(scheduler, baseDeps({
      dbModule: { getDb: () => db, getDomainDb: () => db, getDbPath: () => 'x' },
      readSessionMetadataBatchOffThread: async ({ coldOffset, coldLimit }) => {
        seen.push({ coldOffset, coldLimit });
        const rows = ['a', 'b', 'c', 'd', 'e'].slice(coldOffset, coldOffset + coldLimit);
        return {
          updates: [], checked: rows.length, live: 0, cold: rows.length,
          nextColdOffset: rows.length < coldLimit ? 0 : coldOffset + coldLimit, missing: [], errors: [],
        };
      },
      flushSessionMetadataUpdatesOffThread: async () => ({ updated: 0 }),
    }));
    const run = findJob(scheduler, 'session-metadata-sync').descriptor.run;
    const r1 = await run({ trigger: 'test' });
    const r2 = await run({ trigger: 'test' });
    const r3 = await run({ trigger: 'test' });
    const r4 = await run({ trigger: 'test' });
    // No live sessions → the per-tick work is the cold sweep's bounded page.
    // 5 rows, 2 per run → cold page sizes 2, 2, 1 (short page wraps cursor), then back to 2.
    assert.equal(r1.cold, 2); assert.equal(r1.checked, 2); assert.equal(seen[0].coldOffset, 0);
    assert.equal(r2.cold, 2); assert.equal(r2.checked, 2); assert.equal(seen[1].coldOffset, 2);
    assert.equal(r3.cold, 1); assert.equal(r3.checked, 1); assert.equal(seen[2].coldOffset, 4);
    assert.equal(r4.cold, 2); assert.equal(r4.checked, 2); assert.equal(seen[3].coldOffset, 0, 'cursor wrapped');
    for (const call of seen) assert.equal(call.coldLimit, 2, 'every page is LIMIT-bounded');
  } finally {
    delete process.env.CTM_METADATA_SYNC_ROWS_PER_RUN;
    delete process.env.CTM_METADATA_SYNC_COLD_SWEEP_TICKS;
    db.close();
  }
});
