'use strict';

// The transcript archive scheduler job and its wiring. The heavy work (filesystem walk, hashing, compression)
// runs in workers/transcript-archive-worker.js; every manifest read/write the worker makes is a db-owner
// op (`transcriptManifestOp`), so the owner stays the single writer of source_archive_manifest.

const { runTranscriptGuard } = require('./transcript-archive-client');

const STORE_METHODS = [
  'readRows', 'ctmSessionIds', 'listByState', 'rowsForUnit', 'importCursors', 'applyArchive',
  'countsByState', 'restampIdentity', 'replaceDigest', 'digestRows', 'digestSizes',
  'replaceDocWrites', 'docWriteScanSizes', // Agent Docs-write payload register
  'listDocSnapshots', // The doc snapshots that register also writes
];

// guard = { isPrimary(): boolean, run(op, input): Promise<result> }
function createGuard({ runOwnerOp, isPrimary, report }) {
  const store = Object.fromEntries(STORE_METHODS.map((method) => [
    method,
    (...args) => runOwnerOp('transcriptManifestOp', { method, args }, { priority: 'low', requestClass: 'background' }),
  ]));
  return { isPrimary, run: (op, input, options) => runTranscriptGuard(op, input, { store, report, ...options }) };
}

const ARCHIVE_INTERVAL_MS = 60 * 60 * 1000;
const SCRUB_INTERVAL_MS = 24 * 60 * 60 * 1000;
const ARCHIVE_TIMEOUT_MS = 60 * 60 * 1000; // a multi-GB compress + verify outlasts the 10 minute default

// The counters the `restoredOriginals` recovery result carries, flattened for the job result and
// its log line. A cycle that skipped the phase (or a guard that never reported one) counts as all zeros.
function _restoredCounts(restoredOriginals) {
  const r = restoredOriginals || {};
  const count = (v) => (Array.isArray(v) ? v.length : 0);
  return {
    units: Number(r.restoredUnits) || 0,
    files: Number(r.restoredFiles) || 0,
    linked: Number(r.linkedFromTrash) || 0,
    decodedBytes: Number(r.decodedBytes) || 0,
    deferredLowDisk: Number(r.deferredLowDisk) || 0,
    targetExists: count(r.targetExists),
    failed: count(r.failed),
  };
}

// Scheduler job `transcript-archive`: archive idle transcripts, purge the trash after the
// grace period, scrub archives once a day. `env` supplies what only the host knows:
//   paths()            -> { projectsRoot, codexSessionsDir, memdaSessionsDir, trashRoot, dataDir? }
//   liveCtmSessionIds() -> ids of CTM sessions with a live PTY (a live session owns its transcript)
//   hostShedding()     -> true while the load-pressure controller is shedding work
//   now()              -> (optional, test seam) ms clock; defaults to Date.now
//   log(line)          -> (optional, test seam) one-line sink; defaults to console.log
// Observability: a skipped cycle and an empty cycle used to look identical in the logs. Every primary run
// now logs exactly one `ran` line, and a run that the `shouldRun` guard held back logs a `deferred` line at most
// once per ARCHIVE_INTERVAL_MS -- with how long it has been waiting and why. A successful run resets the
// deferral state. `deferReason` (5th argument, optional) is a function returning a short reason string ('' when
// none); without it the reason is 'guard'.
function registerArchiveJob(scheduler, guard, env, shouldRun, deferReason) {
  let first = true;
  let claudeAfter = '';
  let codexAfter = '';
  let memdaAfter = '';
  let claudeDigestAfter = '';
  let digestAfter = '';
  let lastScrubAt = 0;
  const nowMs = () => (typeof env.now === 'function' ? Number(env.now()) : Date.now());
  const log = typeof env.log === 'function' ? env.log : console.log;
  // Deferral state: startedAt = when the guard first held a cycle back, checks/reasons = what it saw,
  // loggedAt = the last `deferred` line, so a long deferral is one line per interval, not one per tick.
  const defer = { startedAt: 0, checks: 0, reasons: new Map(), loggedAt: 0 };
  const resetDefer = () => { defer.startedAt = 0; defer.checks = 0; defer.reasons.clear(); defer.loggedAt = 0; };
  const guardedShouldRun = typeof shouldRun === 'function' ? (...args) => {
    if (shouldRun(...args)) return true;
    const now = nowMs();
    if (!defer.startedAt) defer.startedAt = now;
    defer.checks += 1;
    const reason = String((typeof deferReason === 'function' ? deferReason() : '') || 'guard');
    defer.reasons.set(reason, (defer.reasons.get(reason) || 0) + 1);
    if (!defer.loggedAt || now - defer.loggedAt >= ARCHIVE_INTERVAL_MS) {
      defer.loggedAt = now;
      const reasons = Array.from(defer.reasons, ([name, count]) => `${name}:${count}`).join(',');
      log(`[transcript-archive] deferred ${Math.floor((now - defer.startedAt) / 60000)}m checks=${defer.checks} reasons=${reasons}`);
    }
    return false;
  } : shouldRun;
  scheduler.register({
    name: 'transcript-archive',
    heavy: true,
    intervalMs: ARCHIVE_INTERVAL_MS,
    startDelayMs: 10 * 60 * 1000,
    priority: 9,
    pool: 'io',
    shouldRun: guardedShouldRun,
    run: async () => {
      if (typeof guard.isPrimary !== 'function' || !guard.isPrimary()) return { skipped: { not_primary: 1 } };
      const now = nowMs();
      const scrub = now - lastScrubAt >= SCRUB_INTERVAL_MS;
      const result = await guard.run('archive', {
        isPrimary: true,
        recover: first,
        maxUnits: 20,
        scanLimit: 400,
        scrub,
        scrubMaxBytes: 2 * 1024 * 1024 * 1024,
        hostShedding: env.hostShedding() === true,
        liveCtmSessionIds: Array.from(env.liveCtmSessionIds()),
        claudeAfter,
        codexAfter,
        memdaAfter,
        ...env.paths(),
      }, { timeoutMs: ARCHIVE_TIMEOUT_MS });
      first = false;
      claudeAfter = result.nextClaudeAfter || '';
      codexAfter = result.nextCodexAfter || '';
      memdaAfter = result.nextMemdaAfter || '';
      if (result.scrubbed) lastScrubAt = now;
      // Idle files whose size changed since their last digest (up to 20 per run; nothing while the host sheds load).
      const digest = env.hostShedding() === true ? null : await guard.run('digest', {
        isPrimary: true, digestLimit: 20, scanLimit: 400, claudeDigestAfter, codexDigestAfter: digestAfter, ...env.paths(),
      }, { timeoutMs: ARCHIVE_TIMEOUT_MS });
      if (digest) {
        claudeDigestAfter = digest.nextClaudeDigestAfter || '';
        digestAfter = digest.nextCodexDigestAfter || '';
      }
      const { archived, bytesIn, bytesOut, trashed, purged, verified, corrupt, skipped } = result;
      const restored = _restoredCounts(result.restoredOriginals);
      const errors = (result.errors || []).length + (digest ? digest.errors.length : 0);
      const waitedMs = defer.startedAt ? Math.max(0, nowMs() - defer.startedAt) : 0;
      log(`[transcript-archive] ran archived=${Number(archived) || 0} restoredUnits=${restored.units} `
        + `restoredFiles=${restored.files} linked=${restored.linked} decodedBytes=${restored.decodedBytes} `
        + `deferredLowDisk=${restored.deferredLowDisk} targetExists=${restored.targetExists} `
        + `restoreFailed=${restored.failed} errors=${errors} waitedMs=${waitedMs}`);
      resetDefer();
      return {
        archived, bytesIn, bytesOut, trashed, purged, verified, corrupt, skipped, digested: digest ? digest.digested : 0,
        errors, restored,
      };
    },
  });
}

// The host facts registerArchiveJob reads, built from the server's live objects.
function createArchiveEnv({ paths, sessions, loadPressure }) {
  return {
    paths,
    // A live PTY owns its transcript: its CTM id and every provider id it resumes under.
    liveCtmSessionIds: () => Array.from(sessions.values()).filter((s) => s && s.ptyProcess)
      .flatMap((s) => [s.id, s.agentSessionId, s._claudeSessionId, s.codexThreadId]).filter(Boolean),
    // The load-pressure controller's own verdict (lib/load-pressure.js getStatus().shedding).
    hostShedding: () => loadPressure.getStatus().shedding === true,
  };
}

module.exports = { createGuard, registerArchiveJob, createArchiveEnv };
