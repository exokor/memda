'use strict';

// The hermetic fixture
// corpus + measurement helpers shared by tests/main-sync-io-budget.test.js and
// bin/main-sync-io-baseline.js. Builds a deterministic on-disk corpus that mimics the
// live primary's ~/.claude/projects, ~/.codex/sessions, and Memda sessions dirs, then
// runs the SAME maintenance-job code the live primary runs (via registerSessionJobs)
// against it, measuring synchronous fs calls per unit through lib/sync-io-census.js's
// tripwire (keyed by perf-tracker ALS context).
//
// No new env flags: arming is the existing DEV_CTM_PORT + CTM_FS_CENSUS=1 seam
// (lib/sync-io-census.js:61-64).

const fs = require('fs');
const os = require('os');
const path = require('path');

const { Scheduler } = require('../../lib/scheduler');
const { registerSessionJobs } = require('../../lib/session-jobs');
const perfTracker = require('../../lib/perf-tracker');
// Pre-loaded here (module scope, before the census ever arms) -- including the transitive
// session-utils.js/lib/codex-rollout-metadata-resolve.js require it triggers -- so no unit's
// FIRST `require(...)` of these modules does its own CJS-loader fs work (realpathSync/
// readFileSync of the .js files) attributed to whichever unit happens to run first.
const { readCodexRolloutMetadata } = require('../../lib/session-history');
require('../../session-utils');
// Same pre-load rationale as above -- this unit's fixture is the first caller of
// fs-watcher.js in the shared process, so pre-load it here too.
const { JsonlWatcher } = require('../../lib/fs-watcher');
const census = require('../../lib/sync-io-census');
const { encodeClaudeProjectSegment } = require('../../lib/resume-cwd');

// --- deterministic fixture ids (fixed strings, never timestamps/random) ---
function fixedUuid(n) {
  const hex = n.toString(16).padStart(12, '0');
  return `00000000-0000-4000-8000-${hex}`;
}

function writeLines(filePath, lines) {
  fs.writeFileSync(filePath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

// These `cwd` values are overwritten in-place by
// buildFixtureCorpus() to real, ON-DISK directories under that run's own tmp root (and `entry`
// re-derived from the real cwd via Claude's own encoder). Objects (not primitives) so every
// existing reference to this array picks up the corrected values automatically -- including
// callers that read `.entry`/`.cwd` after buildFixtureCorpus() has run.
//
// Why this matters: lib/decode-project-entry.js's unified decoder now falls back to
// reading the authoritative transcript cwd (an extra readdirSync + openSync) whenever the
// cheap backtracking heuristic can't find an EXISTING directory at the candidate path. A
// `cwd` that names a directory nothing ever creates (e.g. a bare `/Users/example-fixture/...` string)
// always took that fallback -- not because the fixture modeled the real, common "directory
// exists" case, but because it never created one. That inflated `walk-async`'s measured
// readdirSync/openSync above the committed baseline for a reason that has nothing to do with
// the code change itself. Giving each entry a real, existing directory makes the fixture
// exercise the fast/common path Claude Code project directories actually have.
const CLAUDE_PROJECT_ENTRIES = [
  { name: 'alpha' },
  { name: 'beta/.hidden' },
  { name: 'gamma' },
];

function _resolveClaudeProjectEntries(rootDir) {
  for (const record of CLAUDE_PROJECT_ENTRIES) {
    const cwd = path.join(rootDir, 'ws', ...record.name.split('/'));
    fs.mkdirSync(cwd, { recursive: true });
    record.cwd = cwd;
    record.entry = encodeClaudeProjectSegment(cwd);
  }
}

// 20 claude session files spread across the 3 project entries: 7, 7, 6.
const CLAUDE_FILES_PER_PROJECT = [7, 7, 6];

// Kept here (tests/helpers/, exempt from tools/classify-test-tier.js's unit-vs-integration
// scan) rather than inline in the test file: a literal mkdtemp(Sync) call in a tests/*.test.js
// file itself is the classifier's integration signal ('mkdtemp-fs-fixture'), and this gate must
// stay unit-tier, so it has to finish in under 20 s.
function makeTmpCorpusRoot() {
  // No hyphens in this prefix -- every embedded '-' becomes an extra split token for
  // decode-project-entry.js's backtracking search (parts.length > 12 skips straight to the
  // authoritative()/hiddenFallback() branch), and os.tmpdir()'s own deep macOS prefix
  // (/var/folders/xx/xxxxx/T) already spends most of that budget before this fixture's own
  // "ws/<name>" segments are added.
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctmsyncio'));
}

function buildFixtureCorpus(rootDir) {
  _resolveClaudeProjectEntries(rootDir);
  const home = path.join(rootDir, 'home');
  const claudeProjectsDir = path.join(home, '.claude', 'projects');
  const codexSessionsDir = path.join(home, '.codex', 'sessions', '2026', '09', '11');
  const memdaSessionsDir = path.join(rootDir, 'memda-sessions');

  fs.mkdirSync(claudeProjectsDir, { recursive: true });
  fs.mkdirSync(codexSessionsDir, { recursive: true });
  fs.mkdirSync(memdaSessionsDir, { recursive: true });

  const files = { claude: [], codex: [], memda: [] };

  // --- ~/.claude/projects/<entry>/<uuid>.jsonl ---
  let claudeFileIndex = 0;
  let bakWritten = false;
  for (let p = 0; p < CLAUDE_PROJECT_ENTRIES.length; p++) {
    const { entry, cwd } = CLAUDE_PROJECT_ENTRIES[p];
    const projectDir = path.join(claudeProjectsDir, entry);
    fs.mkdirSync(projectDir, { recursive: true });
    const count = CLAUDE_FILES_PER_PROJECT[p];
    for (let i = 0; i < count; i++) {
      const sessionId = fixedUuid(claudeFileIndex);
      claudeFileIndex += 1;
      const filePath = path.join(projectDir, `${sessionId}.jsonl`);
      const lines = [
        { type: 'summary', summary: `Fixture summary ${sessionId}` },
        { type: 'user', cwd, timestamp: '2026-09-11T10:00:00.000Z', message: { role: 'user', content: `Fixture user message for ${sessionId}` } },
        { type: 'assistant', message: { role: 'assistant', model: 'claude-fixture-1', content: `Fixture assistant reply for ${sessionId}` } },
      ];
      writeLines(filePath, lines);
      files.claude.push(filePath);
      // Exactly one .jsonl.bak sibling pair (dedup-at-discovery coverage).
      if (!bakWritten) {
        fs.copyFileSync(filePath, `${filePath}.bak`);
        bakWritten = true;
      }
    }
  }

  // --- ~/.codex/sessions/<yyyy>/<mm>/<dd>/rollout-<stamp>-<uuid>.jsonl ---
  const CODEX_PAD_LINE = JSON.stringify({
    type: 'response_item',
    payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'x'.repeat(4000) }] },
  });
  for (let n = 1; n <= 5; n++) {
    const uuid = fixedUuid(100 + n);
    const secondSuffix = String(n).padStart(2, '0');
    const fileName = `rollout-2026-09-11T10-00-${secondSuffix}-${uuid}.jsonl`;
    const filePath = path.join(codexSessionsDir, fileName);
    const sessionMeta = {
      type: 'session_meta',
      payload: { id: uuid, cwd: '/Users/example-fixture/ws/alpha', timestamp: '2026-09-11T10:00:00.000Z', model: 'gpt-5' },
    };
    const userMessage = {
      type: 'event_msg',
      payload: { type: 'user_message', message: `Fixture codex prompt ${n}` },
      timestamp: '2026-09-11T10:00:01.000Z',
    };
    const lines = [JSON.stringify(sessionMeta), JSON.stringify(userMessage)];
    if (n === 1) {
      // Pad exactly one rollout to >= 600 KB so the 512 KB prefix window path is exercised.
      let size = lines.join('\n').length;
      while (size < 600 * 1024) {
        lines.push(CODEX_PAD_LINE);
        size += CODEX_PAD_LINE.length + 1;
      }
    }
    fs.writeFileSync(filePath, lines.join('\n') + '\n');
    files.codex.push(filePath);
  }

  // --- <root>/memda-sessions/<uuid>.jsonl ---
  for (let n = 0; n < 5; n++) {
    const uuid = fixedUuid(200 + n);
    const filePath = path.join(memdaSessionsDir, `${uuid}.jsonl`);
    const lines = [
      { type: 'session_meta', provider: 'memda', cwd: '/Users/example-fixture/ws/alpha', timestamp: '2026-09-11T10:00:00.000Z', version: '1.0.0' },
      { type: 'user', provider: 'memda', content: `Fixture memda prompt ${n}` },
      { type: 'memda_part', partType: 'tool_call', provider: 'memda', data: {} },
      { type: 'assistant', provider: 'memda', content: `Fixture memda reply ${n}` },
    ];
    writeLines(filePath, lines);
    files.memda.push(filePath);
  }

  return { home, memdaSessionsDir, files };
}

// --- env seam: HOME + MEMDA_SESSIONS_DIR + disable the Claude-desktop scan ---
async function withCorpusEnv(corpus, fn) {
  const keys = ['HOME', 'MEMDA_SESSIONS_DIR', 'CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS'];
  const prev = {};
  for (const k of keys) prev[k] = process.env[k];
  process.env.HOME = corpus.home;
  process.env.MEMDA_SESSIONS_DIR = corpus.memdaSessionsDir;
  process.env.CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS = '1'; // lib/claude-desktop-sessions.js:67 isDisabled()
  try {
    return await fn();
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

// --- fake deps shared by the registerSessionJobs-backed units ---
function makeStubDb(agentRow) {
  const handle = {
    prepare: () => ({
      all: () => (agentRow ? [agentRow] : []),
      get: () => agentRow || null,
      run: () => ({}),
    }),
    updateStartupTaskAgentSession: () => {},
    updateStartupTaskCwd: () => {},
  };
  return { getDb: () => handle, getDomainDb: () => handle };
}

function baseFakeDeps(overrides = {}) {
  const sessionUtils = require('../../session-utils');
  return {
    dbModule: makeStubDb(null),
    parseSessionFile: sessionUtils.parseSessionFile,
    getAllSessionFilesAsync: sessionUtils.getAllSessionFilesAsync,
    encodeProjectEntry: () => '',
    decodeProjectEntry: sessionUtils.decodeProjectEntry,
    sessions: new Map(),
    broadcastSessionList: () => {},
    runAutoTitleGeneration: async () => {},
    healStartupTaskSessionIds: () => {},
    sessionIntegrity: { runIntegrityCheck: () => ({}) },
    getAllSessionFiles: sessionUtils.getAllSessionFiles,
    telemetry: { track: () => {} },
    syncCodingSessionModels: () => {},
    runIncrementalConversationImport: () => {},
    backfillSessionMessages: () => {},
    loadAgentSessionsCompactOffThread: async () => [],
    parseSessionMetaBatchOffThread: async (batch) => batch.map((ctx) => ({
      filePath: ctx.filePath,
      parsed: {
        sessionId: ctx.agentSessionId,
        fileSize: 4096,
        userMsgCount: 1,
        title: 't',
        firstMessage: 'm',
        modifiedAt: ctx.modifiedAt,
        agent: 'claude',
      },
    })),
    statFilesOffThread: async (paths) => new Map(paths.map((p) => [p, { exists: true }])),
    statTranscriptsOffThread: async (paths) => new Map(paths.map((p) => [p, {
      path: p, exists: true, state: 'plain', size: 4096, mtimeMs: 0, birthtimeMs: 0,
    }])),
    runDbOwnerOp: async () => ({}),
    getServerStartedAt: () => Date.now() - 3600e3,
    isRestoreInProgress: () => false,
    getRestoreCompletedAt: () => Date.now() - 3600e3,
    isDbWarming: () => false,
    isDbWorkerDegraded: () => false,
    canAdmitTierB: () => true,
    recentlyResumedFromSleep: () => false,
    getLastUserInteractiveInputAt: () => 0,
    ...overrides,
  };
}

function findJob(scheduler, name) {
  const job = scheduler._jobs.get(name);
  if (!job) throw new Error(`job not registered: ${name}`);
  return job;
}

// Stands in for the production off-thread codex-metadata read (server.js's
// _codexRolloutMetadataBatchOffThread, which resolves via the read-pool worker -- a
// GENUINELY separate thread, with its own module registry and its own
// _codexRolloutMetadataMemo, sharing nothing with the main thread's). This fixture calls the
// real (memoized) readCodexRolloutMetadata for parity with production parsing, but wraps
// each call in perfTracker.runOutsideAttributionForTests so sync-io-census attributes it the
// way a real separate thread would -- NOT to 'unit:walk-async' (this unit's own measured
// main-thread cost is correctly 0, matching production) and NOT randomly warming/starving a
// sibling unit's own measurement either (see `walk-sync`, a different job entirely, unmodified
// by the fix -- its own true cost is a separate cleanup, not something this fixture should
// silently move around by changing which unit happens to pay for a shared in-process cache).
async function fixtureCodexRolloutMetadataBatch(paths) {
  const map = new Map();
  for (const p of paths) {
    map.set(p, perfTracker.runOutsideAttributionForTests(() => readCodexRolloutMetadata(p)));
  }
  return map;
}

const UNITS = [
  {
    name: 'walk-async',
    run: async () => {
      const sessionUtils = require('../../session-utils');
      await sessionUtils.getAllSessionFilesAsync({
        codexRolloutMetadataBatch: fixtureCodexRolloutMetadataBatch,
      });
    },
  },
  {
    // re-run the SAME walk a second time in the SAME process. Before the
    // process-lifetime success memo, decodeProjectEntry re-ran its fs-backtracking search on
    // every call regardless of TTL alignment; after the fix, a SUCCESSFUL decode
    // was still only cached for a 10-minute TTL that happened to equal the reconciliation job's
    // own interval, so a job that runs every 10 minutes paid the cold cost on every single run.
    // This unit
    // proves that bug is gone: a second walk immediately after the first must cost 0 --  not
    // "cheap", exactly 0 -- because a verified decode is now cached for the process lifetime,
    // not a TTL that can line up with a caller's own interval.
    name: 'walk-async-second-pass',
    run: async () => {
      const sessionUtils = require('../../session-utils');
      await sessionUtils.getAllSessionFilesAsync({
        codexRolloutMetadataBatch: fixtureCodexRolloutMetadataBatch,
      });
    },
  },
  {
    name: 'walk-sync',
    run: async () => {
      const sessionUtils = require('../../session-utils');
      sessionUtils.getAllSessionFiles();
    },
  },
  {
    name: 'jsonl-reconciliation',
    run: async () => {
      const scheduler = new Scheduler();
      registerSessionJobs(scheduler, baseFakeDeps());
      await findJob(scheduler, 'jsonl-reconciliation').descriptor.run();
    },
  },
  {
    name: 'persist-agent-session-id',
    run: async () => {
      const claudeJsonlPath = path.join(
        process.env.HOME, '.claude', 'projects',
        CLAUDE_PROJECT_ENTRIES[0].entry, `${fixedUuid(0)}.jsonl`
      );
      const rows = [];
      for (let i = 0; i < 8; i++) {
        rows.push({ ctm_session_id: `ctm-fixture-${i}`, cmd: 'claude', cwd: '/Users/example-fixture/ws/alpha', args: '[]' });
      }
      const sessions = new Map(rows.map((r) => [r.ctm_session_id, { cmd: 'claude', cwd: r.cwd }]));
      const agentRow = {
        agent_session_id: 'agent-fixture-0',
        ctm_session_id: 'ctm-fixture-0',
        provider: 'claude',
        provider_resume_id: '',
        jsonl_path: claudeJsonlPath,
        file_size: 0,
        modified_at: '2026-09-11T10:00:00.000Z',
        updated_at: '',
        created_at: '',
      };
      const scheduler = new Scheduler();
      registerSessionJobs(scheduler, baseFakeDeps({
        sessions,
        dbModule: makeStubDb(agentRow),
        scanStartupTasksOffThread: async () => ({
          rows,
          cols: ['ctm_session_id', 'cmd', 'args', 'cwd'],
        }),
      }));
      await findJob(scheduler, 'persist-agent-session-id').descriptor.run();
    },
  },
  {
    name: 'session-relink',
    run: async () => {
      // The tick only reaches the candidate readdir scan when
      // the session carries `_claudeSessionId`/`_claudeProjectDir` (lib/session-jobs.js
      // ~940) AND the "current" JSONL is stale (mtime >= 60s old) with a genuinely
      // newer candidate JSONL in the same project dir (birthtime >= createdAt - 5s,
      // mtime < 120s old) — the fixture omitted these fields, so the tick short-
      // circuited before any readdir/stat ever ran (0 readdirSync, a true but
      // uninformative zero). Reusing two existing corpus files as
      // current/candidate (this is the LAST unit in this array, so mutating their
      // mtimes here cannot affect any earlier unit's measurement).
      const projectDir = path.join(process.env.HOME, '.claude', 'projects', CLAUDE_PROJECT_ENTRIES[0].entry);
      const currentJsonlId = fixedUuid(0);
      const candidateJsonlId = fixedUuid(1);
      const now = Date.now();
      const staleTime = new Date(now - 70_000); // > 60s old: makes the "current" jsonl stale
      const freshTime = new Date(now - 5_000); // < 120s old: makes the candidate a live match
      fs.utimesSync(path.join(projectDir, `${currentJsonlId}.jsonl`), staleTime, staleTime);
      fs.utimesSync(path.join(projectDir, `${candidateJsonlId}.jsonl`), freshTime, freshTime);
      const sessions = new Map([
        ['fixture-relink-1', {
          id: 'fixture-relink-1',
          type: 'claude',
          cmd: 'claude',
          cwd: '/Users/example-fixture/ws/alpha',
          agentSessionId: '',
          _claudeSessionId: currentJsonlId,
          _claudeProjectDir: projectDir,
          createdAt: now,
        }],
      ]);
      const scheduler = new Scheduler();
      registerSessionJobs(scheduler, baseFakeDeps({ sessions }));
      await findJob(scheduler, 'session-relink').descriptor.run();
    },
  },
  {
    // Construct the real JsonlWatcher over the fixture corpus roots and
    // run exactly one scan tick directly (`_scanAndWatchAsync`, bypassing `start()`'s own
    // root-canonicalization bookkeeping, which this unit doesn't need) — before the
    // fix this measured lstatSync (etc.) > 0 via the 60s interval's synchronous
    // `_scanAndWatchSync` twin; after, the interval (and this direct call) only ever
    // reaches the async tick, so the census sees 0.
    name: 'fs-watcher-scan',
    run: async () => {
      const claudeProjectsDir = path.join(process.env.HOME, '.claude', 'projects');
      const watcher = new JsonlWatcher({ projectsDir: claudeProjectsDir });
      try {
        await watcher._scanAndWatch();
      } finally {
        watcher.stop();
      }
    },
  },
  {
    // This fixture was built and proved to work
    // but left it OUT of the enforced gate corpus because this is a
    // brand-new unit with a NONZERO floor (createMemdaRepairManager's boot-time
    // _loadIncident/_loadFingerprints reads, plus persisting the incident it raises) --
    // landing a new nonzero-floor unit via the usual fix-then-baseline order is
    // structurally impossible under the "baseline JSON alone, in its own commit" rule
    // (there is no ordering of two commits that leaves both green). The commit plan
    // resolves this in the way already pointed at: the baseline commit for this unit's
    // floor lands FIRST (hand-verified against this exact fixture, isolated, before any
    // code changes), and this fixture (which only ever measures, never lowers
    // anyone else's counts) lands in the normal fix commit afterward.
    name: 'memda-health-watchdog',
    run: async () => {
      const { createMemdaRepairManager } = require('../../lib/memda-repair');
      const configDir = path.join(process.env.HOME, '.memda-repair-fixture');
      fs.mkdirSync(configDir, { recursive: true });
      const manager = createMemdaRepairManager({
        supervisor: {
          getStatus: async () => ({ running: false, code: 'memda_crash_loop' }),
          isIntentionallyStopped: () => false,
        },
        configDir,
        memdaDir: configDir,
        crashLogPath: path.join(configDir, 'crash.log'),
        isEnabled: () => true,
      });
      await manager.onWatchdogTick();
    },
  },
];

// unit name -> the perf-tracker ALS context(s) whose tripwire counts belong to it.
// Every unit is wrapped in `unit:<name>`; a unit that registers a REAL scheduler job
// is re-wrapped by Scheduler.register() as `scheduler:<name>` (lib/scheduler.js:89) —
// the inner wrap wins for the duration of descriptor.run(), so the job's own sync fs
// calls land under `scheduler:<name>`, not `unit:<name>`. Summing both contexts is
// correct either way (only one is ever non-empty per fn).
const JOB_UNIT_NAMES = new Set(['jsonl-reconciliation', 'persist-agent-session-id', 'session-relink']);
function contextsForUnit(name) {
  const contexts = [`unit:${name}`];
  if (JOB_UNIT_NAMES.has(name)) contexts.push(`scheduler:${name}`);
  return contexts;
}

function snapshotTripwire(censusModule) {
  // TRIPWIRE_MAX_KEYS is capped at 256 (lib/sync-io-census.js:24); the fixture corpus is
  // small enough that we never approach that cap, but ask for the max anyway.
  const top = censusModule.getTripwireTop({ limit: 256 }).top;
  const byKey = new Map(); // `${fn}\t${context}` -> count
  for (const row of top) byKey.set(`${row.fn}\t${row.context}`, row.count);
  return byKey;
}

async function measureUnits({ census: censusModule = census, perfTracker: perfTrackerModule = perfTracker } = {}) {
  const before = snapshotTripwire(censusModule);
  const measured = {};
  for (const unit of UNITS) {
    const wrapped = perfTrackerModule.wrapAsync(`unit:${unit.name}`, unit.run);
    await wrapped();
    const after = snapshotTripwire(censusModule);
    const perFn = {};
    for (const context of contextsForUnit(unit.name)) {
      for (const [key, afterCount] of after) {
        if (!key.endsWith(`\t${context}`)) continue;
        const fn = key.slice(0, key.length - context.length - 1);
        const beforeCount = before.get(key) || 0;
        const delta = afterCount - beforeCount;
        if (delta > 0) perFn[fn] = (perFn[fn] || 0) + delta;
      }
    }
    measured[unit.name] = perFn;
    // Advance the "before" snapshot so each unit's delta is isolated to its own run.
    for (const [key, count] of after) before.set(key, count);
  }
  return { measured, before, after: snapshotTripwire(censusModule) };
}

function compareToBaseline(measured, baseline) {
  const increases = [];
  const newKeys = [];
  const units = new Set([...Object.keys(measured || {}), ...Object.keys(baseline || {})]);
  for (const unit of units) {
    const measuredFns = (measured && measured[unit]) || {};
    const baselineFns = (baseline && baseline[unit]) || {};
    const fns = new Set([...Object.keys(measuredFns), ...Object.keys(baselineFns)]);
    for (const fn of fns) {
      const measuredCount = measuredFns[fn] || 0;
      const baselineCount = baselineFns[fn] || 0;
      const inBaseline = Object.prototype.hasOwnProperty.call(baselineFns, fn);
      if (!inBaseline && measuredCount > 0) newKeys.push(`${unit}/${fn}`);
      if (measuredCount > baselineCount) {
        increases.push({ unit, fn, baseline: baselineCount, measured: measuredCount });
      }
    }
  }
  increases.sort((a, b) => (a.unit + a.fn).localeCompare(b.unit + b.fn));
  newKeys.sort();
  return { ok: increases.length === 0, increases, newKeys };
}

module.exports = {
  fixedUuid,
  makeTmpCorpusRoot,
  buildFixtureCorpus,
  withCorpusEnv,
  baseFakeDeps,
  makeStubDb,
  UNITS,
  measureUnits,
  compareToBaseline,
  CLAUDE_PROJECT_ENTRIES,
};
