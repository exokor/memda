'use strict';

// R4-6: `session-relink` uncached stat fan-out. The 30s job stat'd the current JSONL plus every
// candidate .jsonl in each project dir with per-file fs.statSync ON MAIN, blocking the event loop.
// Fix: two-phase — collect all paths for the tick, ONE batched statFilesOffThread call, then run the
// decision/DB phase on main only for candidates whose mtime beat the current file. Also adds a
// shouldRun startup-maintenance guard (the job had none).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { registerSessionJobs } = require('../lib/session-jobs');
const { Scheduler } = require('../lib/scheduler');

const SLUG = 'lineage-slug-r4-6';

function makeProjectDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-r4-6-proj-'));
  return dir;
}

function writeJsonl(dir, id, { slug = SLUG, cwd = '/tmp/r4-6-cwd', mtimeAgoMs = 0 } = {}) {
  const p = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(p, JSON.stringify({ sessionId: id, slug, cwd, timestamp: new Date().toISOString(), type: 'user' }) + '\n');
  if (mtimeAgoMs > 0) {
    const t = new Date(Date.now() - mtimeAgoMs);
    fs.utimesSync(p, t, t);
  }
  return p;
}

function makeHarness({ statFilesOffThread, sessionsEntries = [], db }) {
  const scheduler = new Scheduler();
  const sessions = new Map(sessionsEntries);
  const ownerMutations = [];
  const telemetryEvents = [];
  const dbModule = {
    getDb: () => db,
    getDomainDb: () => db,
    updateStartupTaskClaudeSession: (...args) => { ownerMutations.push(['updateStartupTaskClaudeSession', args]); },
    upsertSession: (...args) => { ownerMutations.push(['upsertSession', args]); },
    getSessionTitleNew: () => null,
    setSessionTitleNew: (...args) => { ownerMutations.push(['setSessionTitleNew', args]); },
  };
  registerSessionJobs(scheduler, {
    dbModule,
    parseSessionFile: () => ({}),
    getAllSessionFilesAsync: async () => [],
    encodeProjectEntry: () => '',
    decodeProjectEntry: () => '',
    sessions,
    broadcastSessionList: () => {},
    runAutoTitleGeneration: async () => {},
    healStartupTaskSessionIds: () => {},
    sessionIntegrity: { runIntegrityCheck: () => ({}) },
    getAllSessionFiles: () => [],
    telemetry: { track: (name, data) => telemetryEvents.push([name, data]) },
    syncCodingSessionModels: () => {},
    statFilesOffThread,
    isRestoreInProgress: () => false,
    getServerStartedAt: () => Date.now() - 10 * 60 * 1000, // past both grace windows
  });
  return { scheduler, sessions, ownerMutations, telemetryEvents, job: scheduler._jobs.get('session-relink') };
}

function memDbWithSlug(ctmSessionId) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE agent_sessions (
    agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, slug TEXT, created_at TEXT
  );`);
  db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, slug, created_at) VALUES (?,?,?,?)')
    .run(ctmSessionId, ctmSessionId, SLUG, '2026-01-01T00:00:00Z');
  return db;
}

// One batched off-thread stat backed by real fs.stat (async) — records call count + paths.
function recordingStatFiles(calls) {
  return async (paths) => {
    calls.push([...paths]);
    const m = new Map();
    for (const p of paths) {
      try {
        const st = await fs.promises.stat(p);
        m.set(p, { path: p, exists: true, size: st.size, mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs || 0 });
      } catch {
        m.set(p, { path: p, exists: false, size: 0, mtimeMs: 0, birthtimeMs: 0 });
      }
    }
    return m;
  };
}

test('R4-6: a newer verified candidate relinks — decision parity through the batched stat map', async () => {
  const dir = makeProjectDir();
  const currentId = 'aaaaaaaa-0000-4000-8000-000000000001';
  const candidateId = 'bbbbbbbb-0000-4000-8000-000000000002';
  writeJsonl(dir, currentId, { mtimeAgoMs: 5 * 60_000 }); // current: stale (>60s)
  writeJsonl(dir, candidateId, { mtimeAgoMs: 30_000 });   // candidate: recent (<120s), newer than current
  const db = memDbWithSlug('ctm-1');
  const calls = [];
  const session = {
    cmd: 'claude',
    type: 'pty',
    cwd: '/tmp/r4-6-cwd',
    createdAt: Date.now() - 60 * 60_000,
    _claudeSessionId: currentId,
    _claudeProjectDir: dir,
  };
  const { job, ownerMutations } = makeHarness({
    statFilesOffThread: recordingStatFiles(calls),
    sessionsEntries: [['ctm-1', session]],
    db,
  });

  const originalStatSync = fs.statSync;
  let mainStats = 0;
  fs.statSync = (...args) => { mainStats++; return originalStatSync(...args); };
  let result;
  try {
    result = await job.descriptor.run();
  } finally {
    fs.statSync = originalStatSync;
  }

  assert.equal(result.relinked, 1, 'newer verified candidate must relink');
  assert.equal(session._claudeSessionId, candidateId, 'in-memory session id moves to the candidate');
  assert.equal(calls.length, 1, 'exactly ONE batched stat op per tick');
  assert.ok(calls[0].includes(path.join(dir, `${currentId}.jsonl`)), 'batch covers the current JSONL');
  assert.ok(calls[0].includes(path.join(dir, `${candidateId}.jsonl`)), 'batch covers the candidate');
  assert.equal(mainStats, 0, 'no fs.statSync on main during the relink tick');
  assert.ok(ownerMutations.some(([name]) => name === 'upsertSession'), 'relink persists through the owner mutation');
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('R4-6: an OLDER candidate does not relink (parity with the legacy per-file stat filters)', async () => {
  const dir = makeProjectDir();
  const currentId = 'aaaaaaaa-0000-4000-8000-000000000003';
  const candidateId = 'bbbbbbbb-0000-4000-8000-000000000004';
  writeJsonl(dir, currentId, { mtimeAgoMs: 5 * 60_000 });
  writeJsonl(dir, candidateId, { mtimeAgoMs: 10 * 60_000 }); // stale candidate (>120s) → filtered
  const db = memDbWithSlug('ctm-2');
  const calls = [];
  const session = {
    cmd: 'claude', type: 'pty', cwd: '/tmp/r4-6-cwd',
    createdAt: Date.now() - 60 * 60_000,
    _claudeSessionId: currentId, _claudeProjectDir: dir,
  };
  const { job } = makeHarness({
    statFilesOffThread: recordingStatFiles(calls),
    sessionsEntries: [['ctm-2', session]],
    db,
  });
  const result = await job.descriptor.run();
  assert.equal(result.relinked, 0, 'older/stale candidate must not relink');
  assert.equal(session._claudeSessionId, currentId, 'session keeps its id');
  assert.equal(calls.length, 1, 'still exactly one batched stat op');
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('R4-6: pool failure skips the tick — no fs.statSync fallback on main, no relink', async () => {
  const dir = makeProjectDir();
  const currentId = 'aaaaaaaa-0000-4000-8000-000000000005';
  writeJsonl(dir, currentId, { mtimeAgoMs: 5 * 60_000 });
  writeJsonl(dir, 'bbbbbbbb-0000-4000-8000-000000000006', { mtimeAgoMs: 30_000 });
  const db = memDbWithSlug('ctm-3');
  const session = {
    cmd: 'claude', type: 'pty', cwd: '/tmp/r4-6-cwd',
    createdAt: Date.now() - 60 * 60_000,
    _claudeSessionId: currentId, _claudeProjectDir: dir,
  };
  const { job } = makeHarness({
    statFilesOffThread: async () => null, // pool unavailable/timeout signal
    sessionsEntries: [['ctm-3', session]],
    db,
  });
  const originalStatSync = fs.statSync;
  let mainStats = 0;
  fs.statSync = (...args) => { mainStats++; return originalStatSync(...args); };
  let result;
  try {
    result = await job.descriptor.run();
  } finally {
    fs.statSync = originalStatSync;
  }
  assert.deepEqual(result, { relinked: 0, skipped: 'stat_offthread_unavailable' });
  assert.equal(mainStats, 0, 'skip-tick fallback must NEVER stat on main');
  assert.equal(session._claudeSessionId, currentId);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('R4-6: shouldRun guard present (startup-maintenance style)', () => {
  const db = memDbWithSlug('ctm-4');
  const { job } = makeHarness({ statFilesOffThread: async () => new Map(), sessionsEntries: [], db });
  assert.equal(typeof job.descriptor.shouldRun, 'function', 'session-relink must have a shouldRun guard');
  db.close();
});
