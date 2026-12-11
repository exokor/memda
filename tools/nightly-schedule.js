#!/usr/bin/env node
'use strict';

// The launchd tick for the nightly gate.
//
// launchd fires `node <this script> tick` every 30 min (StartInterval 1800) and once
// at load (RunAtLoad) -- see launchd/local.ctm-memda-nightly-gate.plist, its sibling directory.
// A tick is cheap: read the last receipt pointer + the attempt log, ask the pure
// decide() whether a run is due, and (only then) run `caffeinate -i bash
// <the gate beside this script>`. Catch-up beats exact time: the window starts
// at the most recent local 03:30 and a night is satisfied by a terminal receipt
// (PASS or FAIL) finished inside it. INCONCLUSIVE (gate rc 3 == admission abort,
// nothing learned) is retried up to MAX_ATTEMPTS_PER_WINDOW, then parked.
//
// No env flag changes behaviour. Every seam the tests need (clock, spawn,
// notifier, gate path, log directory, host load) is a function parameter.
// The one CLI verb beyond `tick` is `tick --dry-run`: report the action and the exact
// command a real tick would run, and write/spawn nothing (see dryRunTick).
// The scheduler never writes receipts, never calls launchctl, never touches
// the gate script. Launchd's own logs are truncated at LOG_TRUNCATE_BYTES.
//
// A night started on a busy host produces load-starved verdicts. A due night now
// starts only when the host is idle by macOS batch(1)'s rule (load average below 1.5 x active
// CPUs), or unconditionally once the admission deadline (windowStart + 4 h == 07:30 local) has
// passed, so a night is never skipped because the machine happened to be busy. A deferral
// consumes no attempt.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { MAX_AGE_MS, resolveNightlyPaths, readLastReceipt } = require('./nightly-receipt');

const DUE_HOUR = 3;                       // local time; provenance: the retired plist :41-45
const DUE_MINUTE = 30;
const MAX_ATTEMPTS_PER_WINDOW = 3;        // Bounds retries of an INCONCLUSIVE night
const LOG_TRUNCATE_BYTES = 5 * 1024 * 1024;  // launchd's own log is truncated at this size
const LOAD_ADMIT_FACTOR = 1.5;                    // macOS batch(1) -- start when load1 < 1.5 x active CPUs
const ADMISSION_DEADLINE_MS = 4 * 60 * 60 * 1000; // windowStart (03:30) + 4 h; after it, run regardless
const NOTIFY_DEDUPE_MS = 24 * 60 * 60 * 1000; // At most one banner per (state, runId) per day
const SCHEDULER_SILENT_MS = 2 * 60 * 60 * 1000; // No tick for 2h means the job is not loaded
// launchd misses StartInterval firings while the job itself runs (man launchd.plist: "If the
// job is running during an interval firing, that interval firing will likewise be missed"),
// so a multi-hour gate necessarily looks tick-less from the outside. While a run is in flight
// health.json carries `running.startedAtMs` and this doubled ceiling applies, since a heavy
// gate can legitimately run for hours.
const RUNNING_SILENT_MS = 8 * 60 * 60 * 1000;
const TERMINAL_VERDICTS = Object.freeze(['PASS', 'FAIL']);
const ATTEMPTS_FILE = 'attempts.jsonl';
const HEALTH_FILE = 'health.json';
const HEALTH_SCHEMA = 1;
const ALERTED_FILE = 'alerted.json';
const LOCK_DIRECTORY = 'tick.lock';
const LOCK_PID_FILE = 'pid';
const LOG_DIRECTORY = Object.freeze(['Library', 'Logs', 'ctm-memda-nightly']);
const LAUNCHD_LOGS = Object.freeze(['launchd.out.log', 'launchd.err.log']);
const SKIP_RUNNING = 'skip:running';

function localDueStamp(y, m, d) { return new Date(y, m, d, DUE_HOUR, DUE_MINUTE, 0, 0).getTime(); }

/** Start of the current due window: the most recent local DUE_HOUR:DUE_MINUTE <= nowMs. */
function windowStart(nowMs) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error('nightly schedule nowMs is invalid');
  const now = new Date(nowMs);
  const today = localDueStamp(now.getFullYear(), now.getMonth(), now.getDate());
  if (today <= nowMs) return today;
  return localDueStamp(now.getFullYear(), now.getMonth(), now.getDate() - 1);
}

/** Start of the next due window strictly after nowMs (also the "nextEligible" stamp). */
function nextWindowStart(nowMs) {
  const start = new Date(windowStart(nowMs));
  const next = localDueStamp(start.getFullYear(), start.getMonth(), start.getDate() + 1);
  if (next > nowMs) return next;
  return localDueStamp(start.getFullYear(), start.getMonth(), start.getDate() + 2);
}

function attemptsInWindow(attempts, start, nowMs) {
  if (!Array.isArray(attempts)) return 0;
  return attempts.filter(attempt => attempt && Number.isSafeInteger(attempt.startedAtMs)
    && attempt.startedAtMs >= start && attempt.startedAtMs <= nowMs).length;
}

// --- the landing queue's depth, read READ-ONLY through the landing queue's own module ---
//
// A landing train's admission lint and the nightly both take port-less host slots, and until
// the nightly could hold them for hours while that lint ran one worker wide. The night therefore
// defers while the landing queue still has work, and the depth is read through the landing queue's
// OWN reader (no second source of truth about what "queued" means). A read that throws is an UNKNOWN
// depth, never a zero: an unreadable queue must not be mistaken for an empty one, so the night runs
// (the `landing-queue` skip is a courtesy, not a gate).
function landingDepthWaiting(depth) {
  if (!depth || typeof depth !== 'object') return 0;
  const queued = Number.isSafeInteger(depth.queued) ? Math.max(0, depth.queued) : 0;
  const inProgress = Number.isSafeInteger(depth.inProgress) ? Math.max(0, depth.inProgress) : 0;
  return queued + inProgress;
}

// The CTM project's directory is the LAYOUT TABLE's, never a literal
// (tools/lib-repo-layout.js#projectDirs): the OSS export moves packages/ctm/ -> packages/ctm/
// and renames tools/ -> tools/, and that table is the one place that knows both spellings.
//
// The two modules are loaded through ONE static relative specifier -- exactly the shape the export's
// own transform rewrites for a moved file (transform.rewriteRequires; see
// the export's path-literals module) -- because a specifier COMPUTED from the table would be
// invisible to the test planner and would need a declared row in tests/dynamic-requires.json (an
// isolated-commit ledger). So the table is used as the CHECK: the directory it names must be the one
// this file's specifier actually resolved to, or this tree's layout and the table disagree and the
// depth is UNKNOWN rather than a read of the wrong project's queue.
function ctmLandingModules({ repoRoot = path.resolve(__dirname, '..') } = {}) {
  const { projectDirs } = require('./lib-repo-layout');
  const dir = projectDirs(repoRoot).ctm;
  if (typeof dir !== 'string' || dir.length === 0) return null;
  // Lazy, so neither project is loaded by a caller that injects its own seam.
  const { landingDir } = require('../packages/ctm/lib/landing/state');
  const queueLib = require('../packages/ctm/lib/landing/queue');
  // `<ctm dir>/lib/landing/state.js` -> the CTM directory itself (three dirnames up).
  const stateFile = require.resolve('../packages/ctm/lib/landing/state');
  const resolved = path.relative(repoRoot, path.dirname(path.dirname(path.dirname(stateFile)))).split(path.sep).join('/');
  if (resolved !== dir) return null;
  return { landingDir, queueLib };
}

/**
 * The read-only default depth reader: the landing root of `cwd` (the repository this scheduler runs
 * from) and the queue's own `listJobs`. Lazy requires so neither project is loaded by a caller that
 * injects its own seam, and so this scheduler never loads the landing queue for a plain `--help`.
 * @returns {{queued:number, inProgress:number}|'unknown'}
 */
function readLandingDepth({ cwd = path.resolve(__dirname, '..') } = {}) {
  try {
    const modules = ctmLandingModules({ repoRoot: cwd });
    if (!modules) return 'unknown';
    const jobs = modules.queueLib.listJobs(modules.landingDir(cwd));
    return {
      queued: jobs.filter(job => job && job.state === 'queued').length,
      inProgress: jobs.filter(job => job && job.state === 'in_progress').length,
    };
  } catch (error) {
    /* REPORT: an unreadable landing queue is an UNKNOWN depth, never an empty one -- the caller
       fails open (no skip) and the reason says the depth could not be read */
    return 'unknown';
  }
}

function terminalReceiptInWindow(last, start, nowMs) {
  return Boolean(last) && TERMINAL_VERDICTS.includes(last.verdict)
    && Number.isSafeInteger(last.finishedAtMs) && last.finishedAtMs >= start && last.finishedAtMs <= nowMs;
}

/**
 * The only place that decides run vs skip.
 * @param {{nowMs:number,
 *          last:null|{finishedAtMs:number, verdict:string},
 *          attempts?:Array<{startedAtMs:number}>,
 *          load1?:number,
 *          ncpu?:number,
 *          landing?:null|{queued:number, inProgress:number}|'unknown'}} input load1/ncpu default to an
 *   idle 1-CPU host, so a caller that knows nothing about load keeps the previous run/skip answer.
 *   `landing` is the landing queue's depth: omitted or null means "not measured", which
 *   never skips; the literal 'unknown' is a FAILED read and also never skips.
 * @returns {{action:'run'|'skip', reason:'due'|'satisfied'|'attempts-exhausted'|'host-busy'|'landing-queue',
 *            load1:number, ncpu:number, landing?:object|'unknown'}} the load the decision was made
 *   under rides along on 'due' and 'host-busy', and the measured landing depth rides along whenever
 *   the caller supplied one (the skip decision and the reason that says the depth was unreadable).
 */
function decide({ nowMs, last = null, attempts = [], load1 = 0, ncpu = 1, landing = undefined } = {}) {
  const start = windowStart(nowMs);
  const used = attemptsInWindow(attempts, start, nowMs);
  // Only a caller that ASKED for the landing queue carries the reading on the decision, so every
  // earlier caller's answer is byte-identical to what it was.
  const landingField = landing === undefined ? {} : { landing };
  if (terminalReceiptInWindow(last, start, nowMs)) return { action: 'skip', reason: 'satisfied' };
  // Bounds retries whatever their outcome: an INCONCLUSIVE night runs until 3 attempts,
  // then parks (attempts-exhausted) instead of re-running every 30 min.
  if (used >= MAX_ATTEMPTS_PER_WINDOW) return { action: 'skip', reason: 'attempts-exhausted' };
  // macOS batch(1) holds a job off a busy machine, but only until the deadline --
  // after windowStart + 4 h (07:30 local) the night runs on a loaded host rather than
  // being skipped entirely. A deferral is not an attempt, so the retry budget is intact.
  if (load1 >= LOAD_ADMIT_FACTOR * ncpu && nowMs < start + ADMISSION_DEADLINE_MS) {
    return { action: 'skip', reason: 'host-busy', load1, ncpu, ...landingField };
  }
  // The landing queue has work waiting for host slots -- the night yields to it, and only
  // until the SAME admission deadline. After the deadline the night starts anyway: the broker's own
  // landing priority already puts the train's rows ahead of the nightly's, so waiting
  // buys nothing and a night skipped past 07:30 would be a night lost. A deferral is not an attempt.
  if (landingDepthWaiting(landing) > 0 && nowMs < start + ADMISSION_DEADLINE_MS) {
    return { action: 'skip', reason: 'landing-queue', landing };
  }
  return { action: 'run', reason: 'due', load1, ncpu, ...landingField };
}

/** Health of the schedule, not of the code under test. */
function health({ nowMs, last = null, attempts = [], maxAgeMs = MAX_AGE_MS } = {}) {
  const start = windowStart(nowMs);
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0) throw new Error('nightly schedule maxAgeMs is invalid');
  const runId = last && typeof last.runId === 'string' ? last.runId : null;
  // A bounded run that ended at the deadline is a FAILED ATTEMPT, and the health line
  // says so instead of leaving the operator to guess why a night produced no verdict. Counted before
  // the receipt branches, so a night that never wrote a receipt still owns up to the deadline.
  const deadlineAttempts = Array.isArray(attempts) ? attempts.filter((attempt) => attempt && attempt.reason === 'deadline'
    && Number.isSafeInteger(attempt.startedAtMs) && attempt.startedAtMs >= start && attempt.startedAtMs <= nowMs).length : 0;
  const deadlineNote = deadlineAttempts ? `; ${deadlineAttempts} attempt(s) ended at the ${Math.round(RUNNING_SILENT_MS / 3600000)}h deadline` : '';
  if (!last || !Number.isSafeInteger(last.finishedAtMs)) return { state: 'stale', detail: `no nightly receipt yet${deadlineNote}`, runId: null };
  if (last.verdict === 'FAIL') return { state: 'red', detail: `last nightly run failed (${runId || 'unknown run'})`, runId };
  const ageMs = nowMs - last.finishedAtMs;
  if (ageMs > maxAgeMs) return { state: 'stale', detail: `last nightly receipt is ${Math.round(ageMs / 3600000)}h old`, runId };
  const used = attemptsInWindow(attempts, start, nowMs);
  if (used >= MAX_ATTEMPTS_PER_WINDOW && !terminalReceiptInWindow(last, start, nowMs)) {
    return { state: 'stuck', detail: `${used} attempts this window without a terminal verdict${deadlineNote}`, runId };
  }
  if (last.verdict === 'PASS') return { state: 'ok', detail: `nightly run passed (${runId || 'unknown run'})${deadlineNote}`, runId };
  // INCONCLUSIVE with attempts still available: the schedule will retry, nothing is wrong yet.
  return { state: 'ok', detail: `last nightly run was ${last.verdict || 'unknown'} at attempt ${used + 1} of ${MAX_ATTEMPTS_PER_WINDOW}${deadlineNote}`, runId };
}

/** The validated `deferred` record of a health.json, or null when it is absent or malformed. */
function deferredView(value) {
  if (!value || typeof value !== 'object') return null;
  if (!Number.isSafeInteger(value.sinceMs) || !Number.isFinite(value.load1) || !Number.isInteger(value.ncpu)) return null;
  return { sinceMs: value.sinceMs, load1: value.load1, ncpu: value.ncpu };
}

/**
 * Read the health.json that tick() wrote. Shared by the status CLI and the
 * morning briefing so both judge silence identically.
 * @param {string} root nightly storage root from resolveNightlyPaths()
 * @param {number} [nowMs]
 * @returns {{health: object|null, ageMs: number|null, silent: boolean, running: object|null,
 *            deferred: null|{sinceMs:number, load1:number, ncpu:number}}}
 */
function readHealthSummary(root, nowMs = Date.now()) {
  let health = null;
  try {
    const value = JSON.parse(fs.readFileSync(path.join(root, HEALTH_FILE), 'utf8'));
    if (value && typeof value === 'object' && value.schema === HEALTH_SCHEMA
      && typeof value.state === 'string' && Number.isSafeInteger(value.atMs)) health = value;
  } catch { /* expected: health.json is absent until the first tick, or unreadable */ }
  const running = health && health.running && Number.isSafeInteger(health.running.startedAtMs) ? health.running : null;
  const deferred = health ? deferredView(health.deferred) : null;
  const ageMs = health ? nowMs - health.atMs : null;
  return { health, ageMs, silent: !health || ageMs > (running ? RUNNING_SILENT_MS : SCHEDULER_SILENT_MS), running, deferred };
}

// --- gate spawn: unmodified `caffeinate -i bash <gate>`, stdout dropped, stderr kept ---
// Linux: `bash <gate>` with no sleep
// inhibitor. `systemd-inhibit --what=sleep` answers "Access denied" to an unprivileged user
// without a polkit rule, and Linux hosts commonly disallow suspend
// outright (`AllowSuspend=no` in a sleep.conf.d drop-in) -- there is nothing to inhibit.

// The gate is BOUNDED. `tools/bounded.js` runs it in its own process group, SIGTERMs the
// group at the deadline and SIGKILLs it 1 s later (exit 124/137), so a nightly gate that hangs
// ends at RUNNING_SILENT_MS -- the SAME constant the scheduler already used
// to call such a run "silent" -- instead of holding host slots until someone notices. `deadlineMs`
// is a caller option so the previous command shape stays exactly what `gateCommand(gatePath)` built
// for every existing caller. The darwin `caffeinate -i` stays OUTSIDE the wrapper: it holds the
// sleep assertion for as long as its own child (bounded.js, which exits at its deadline) runs.
function gateCommand(gatePath, platform = process.platform, { deadlineMs = null } = {}) {
  if (typeof gatePath !== 'string' || !path.isAbsolute(gatePath)) throw new Error('nightly schedule gate path must be absolute');
  const guarded = deadlineMs === null
    ? ['bash', gatePath]
    : [process.execPath, path.join(__dirname, 'bounded.js'), '--deadline-ms', String(deadlineMs), '--', 'bash', gatePath];
  if (platform === 'linux') return { command: guarded[0], args: guarded.slice(1) };
  return { command: 'caffeinate', args: ['-i', ...guarded] };
}

// The two exits a deadline kill produces (`bounded.js`: 124 its own SIGTERM deadline,
// 137 the SIGKILL escalation). Read by runGate so the attempt row and health can say WHY the night
// ended instead of recording an anonymous non-zero exit.
const DEADLINE_EXIT_CODES = Object.freeze([124, 137]);

function deadlineReason(exitCode) {
  return DEADLINE_EXIT_CODES.includes(exitCode) ? 'deadline' : null;
}

function spawnGate({ command, args }) {
  const result = spawnSync(command, args, { stdio: ['ignore', 'ignore', 'inherit'] });
  return { exitCode: Number.isSafeInteger(result.status) ? result.status : null, error: result.error ? result.error.message : null };
}

// --- notification ---

function notifyMacOS({ state, detail }) {
  const message = `Nightly gate ${state}: ${detail}`.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 300);
  const script = `display notification ${JSON.stringify(message)} with title ${JSON.stringify('Nightly gate')}`;
  const result = spawnSync('osascript', ['-e', script], { stdio: ['ignore', 'ignore', 'ignore'] });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`osascript exited with ${result.status}`);
  return { state };
}

function readAlerted(root) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(root, ALERTED_FILE), 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch { /* expected: alerted.json is absent or unreadable, i.e. nothing was alerted yet */ return null; }
}

function maybeNotify({ paths, state, detail, runId, nowMs, notify = notifyMacOS }) {
  if (state === 'ok') return { notified: false, key: null };
  const key = `${state}|${runId || 'none'}`;
  const previous = readAlerted(paths.root);
  if (previous && previous.schema === 1 && previous.key === key
    && Number.isSafeInteger(previous.atMs) && nowMs - previous.atMs < NOTIFY_DEDUPE_MS) {
    return { notified: false, key };
  }
  // Stamped before the delivery attempt so a broken notifier (osascript from a
  // LaunchAgent is unproven) cannot re-notify every 30 minutes.
  writePrivateJson(path.join(paths.root, ALERTED_FILE), { schema: 1, key, atMs: nowMs });
  try { notify({ state, detail, runId, key }); }
  catch (error) {
    process.stderr.write(`[nightly-schedule] notification failed: ${error.message}\n`);
    return { notified: false, key, error: error.message };
  }
  return { notified: true, key };
}

// --- private storage helpers (root is 0700 via resolveNightlyPaths; files are 0600) ---

function writePrivateJson(file, value) {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`);
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(fd, Buffer.from(`${JSON.stringify(value)}\n`));
    fs.fsyncSync(fd);
  } finally { if (fd !== undefined) fs.closeSync(fd); }
  try { fs.renameSync(temporary, file); }
  catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* expected: the rename failure already consumed or lost the temporary */ }
    throw error;
  }
  return file;
}

function appendAttempt(file, row) {
  const fd = fs.openSync(file, 'a', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(row)}\n`);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.chmodSync(file, 0o600);
  return row;
}

function readAttempts(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const byStartedAt = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); }
    catch { continue; /* handle: a torn or foreign line is not an attempt record */ }
    if (!row || typeof row !== 'object' || !Number.isSafeInteger(row.startedAtMs)) continue;
    // A started row is appended before the spawn and the finished row after it, so the
    // later line for the same startedAtMs wins (one attempt, same slot).
    byStartedAt.set(row.startedAtMs, {
      startedAtMs: row.startedAtMs,
      finishedAtMs: Number.isSafeInteger(row.finishedAtMs) ? row.finishedAtMs : null,
      exitCode: Number.isSafeInteger(row.exitCode) ? row.exitCode : null,
      // The only reason a release writes today is 'deadline' (bounded.js's 124/137). It is
      // omitted for every other attempt, so an earlier attempts.jsonl reads exactly as it did.
      ...(typeof row.reason === 'string' && row.reason ? { reason: row.reason } : {}),
    });
  }
  return [...byStartedAt.values()].sort((left, right) => left.startedAtMs - right.startedAtMs);
}

function truncateLogs(directory) {
  const truncated = [];
  for (const name of LAUNCHD_LOGS) {
    const file = path.join(directory, name);
    let stat;
    try { stat = fs.statSync(file); }
    catch (error) {
      if (error.code !== 'ENOENT') process.stderr.write(`[nightly-schedule] launchd log unreadable: ${file}: ${error.message}\n`);
      continue;
    }
    if (stat.size <= LOG_TRUNCATE_BYTES) continue;
    try { fs.truncateSync(file, 0); truncated.push(file); }
    catch (error) { process.stderr.write(`[nightly-schedule] launchd log truncate failed: ${file}: ${error.message}\n`); }
  }
  return truncated;
}

// --- lock: mkdir + pid file; a lock whose owner is gone is reclaimed ---

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

function readLockPid(directory) {
  try {
    const value = Number.parseInt(fs.readFileSync(path.join(directory, LOCK_PID_FILE), 'utf8').trim(), 10);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  } catch { /* expected: the pid file is mid-write, missing, or unreadable -- treated as a stale lock */ return null; }
}

function acquireLock(root, { isAlive = processAlive } = {}) {
  const directory = path.join(root, LOCK_DIRECTORY);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.mkdirSync(directory, { mode: 0o700 });
      fs.writeFileSync(path.join(directory, LOCK_PID_FILE), `${process.pid}\n`, { mode: 0o600 });
      return { acquired: true, directory, pid: process.pid };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const holder = readLockPid(directory);
      if (holder !== null && holder !== process.pid && isAlive(holder)) return { acquired: false, directory, holder };
      try { fs.rmSync(directory, { recursive: true, force: true }); }
      catch (cleanupError) {
        process.stderr.write(`[nightly-schedule] stale lock cleanup failed: ${cleanupError.message}\n`);
        return { acquired: false, directory, holder };
      }
    }
  }
  return { acquired: false, directory, holder: readLockPid(directory) };
}

function releaseLock(lock) {
  if (!lock || !lock.acquired) return false;
  try { fs.rmSync(lock.directory, { recursive: true, force: true }); return true; }
  catch (error) {
    process.stderr.write(`[nightly-schedule] lock release failed: ${error.message}\n`);
    return false;
  }
}

// --- tick ---

function lastReceiptView(receipt) {
  if (!receipt || typeof receipt !== 'object' || !Number.isSafeInteger(receipt.finishedAtMs)) return null;
  return {
    finishedAtMs: receipt.finishedAtMs,
    verdict: typeof receipt.verdict === 'string' ? receipt.verdict : null,
    runId: typeof receipt.runId === 'string' ? receipt.runId : null,
  };
}

function runGate({ paths, gatePath, now, spawn, startedAtMs = now(), load1 = 0, ncpu = 1, platform = process.platform, deadlineMs = RUNNING_SILENT_MS }) {
  const file = path.join(paths.root, ATTEMPTS_FILE);
  // The load the night was admitted under is part of the attempt record.
  appendAttempt(file, { startedAtMs, finishedAtMs: null, exitCode: null, load1, ncpu });
  let outcome;
  // Every real launch goes through bounded.js with the scheduler's own silence ceiling, so
  // a hung gate can no longer run for hours. `deadlineReason` names the 124/137 kill in the row.
  try { outcome = spawn(gateCommand(gatePath, platform, { deadlineMs })) || {}; }
  catch (error) { outcome = { exitCode: null, error: error.message }; }
  const finishedAtMs = now();
  const exitCode = Number.isSafeInteger(outcome.exitCode) ? outcome.exitCode : null;
  const reason = deadlineReason(exitCode);
  appendAttempt(file, { startedAtMs, finishedAtMs, exitCode, load1, ncpu, ...(reason ? { reason } : {}) });
  return { startedAtMs, finishedAtMs, exitCode, error: outcome.error || null, reason };
}

/** The one shape of health.json, written both before and after a run. */
function writeHealth(file, { atMs, report, last, nextEligible, running = null, deferred = null }) {
  writePrivateJson(file, {
    schema: HEALTH_SCHEMA,
    atMs,
    state: report.state,
    detail: report.detail,
    runId: report.runId,
    lastVerdict: last ? last.verdict : null,
    lastFinishedAtMs: last ? last.finishedAtMs : null,
    nextEligible,
    ...(running ? { running } : {}),
    ...(deferred ? { deferred } : {}),
  });
}

/** The `deferred.sinceMs` a previous health.json carried, or null when absent or malformed. */
function readDeferredSince(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    const sinceMs = value && typeof value === 'object' && value.deferred ? value.deferred.sinceMs : null;
    return Number.isSafeInteger(sinceMs) && sinceMs >= 0 ? sinceMs : null;
  } catch { /* expected: health.json is absent before the first tick, or unreadable */ return null; }
}

/**
 * One launchd tick. Every seam is a parameter.
 * @returns {{status:'ok'|'skip:running', ...}}
 */
function tick({
  paths, gatePath, now = Date.now, spawn = spawnGate, notify = notifyMacOS, logDirectory,
  loadavg = () => os.loadavg()[0], cpus = () => os.cpus().length, // logical CPUs: the unit loadavg is relative to (not a pool width)
  // The landing queue's depth, injected exactly like loadavg/cpus so a test never reads a
  // real landing root. The default is "not measured" (null): a caller that says nothing about the
  // landing queue keeps the previous run/skip answer. main() injects the real read-only reader.
  landingDepth = null,
  // The platform gateCommand shapes the command for, and the bound the gate runs under.
  platform = process.platform,
  gateDeadlineMs = RUNNING_SILENT_MS,
} = {}) {
  if (!paths || typeof paths !== 'object' || typeof paths.root !== 'string' || typeof paths.home !== 'string') throw new Error('nightly schedule paths are invalid');
  const atMs = now();
  const truncated = truncateLogs(logDirectory || path.join(paths.home, ...LOG_DIRECTORY));
  const lock = acquireLock(paths.root);
  if (!lock.acquired) return { status: SKIP_RUNNING, holderPid: lock.holder, atMs, truncated };
  try {
    const before = readLastReceipt(paths);
    const lastBefore = lastReceiptView(before.receipt);
    const attemptsBefore = readAttempts(path.join(paths.root, ATTEMPTS_FILE));
    const load1 = loadavg();
    const ncpu = cpus();
    // `typeof === 'function'` rather than a truthiness test: a seam that is present but falsy is
    // "nothing was passed", and a seam that THROWS is the unknown depth readLandingDepth reports.
    const landingSeam = typeof landingDepth === 'function' ? landingDepth : null;
    let landing = null;
    if (landingSeam) {
      try { landing = landingSeam(); }
      catch (error) { landing = 'unknown'; /* REPORT: the depth could not be read -- decide() then declines to skip and says so */ }
    }
    const decision = decide({ nowMs: atMs, last: lastBefore, attempts: attemptsBefore, load1, ncpu, ...(landingSeam ? { landing } : {}) });
    const healthFile = path.join(paths.root, HEALTH_FILE);
    let run = null;
    if (decision.action === 'run') {
      // Pre-run stamp: launchd misses interval firings while this job runs, so without it a
      // multi-hour gate reads as a silent scheduler (see RUNNING_SILENT_MS). The post-run
      // write below replaces it and never carries `running`.
      const startedAtMs = now();
      writeHealth(healthFile, {
        atMs: startedAtMs,
        report: health({ nowMs: startedAtMs, last: lastBefore, attempts: attemptsBefore }),
        last: lastBefore,
        nextEligible: startedAtMs,
        running: { startedAtMs },
      });
      run = runGate({ paths, gatePath, now, spawn, startedAtMs, load1, ncpu, platform, deadlineMs: gateDeadlineMs });
    }
    const last = lastReceiptView((run ? readLastReceipt(paths) : before).receipt);
    const attempts = readAttempts(path.join(paths.root, ATTEMPTS_FILE));
    const healthAtMs = now();
    const report = health({ nowMs: healthAtMs, last, attempts });
    // A deferral carries the load it saw and the instant the host first got busy, so
    // the briefing can say how long the night has been waiting. `sinceMs` survives a chain
    // of busy ticks and is dropped by the first tick that runs.
    const deferred = decision.reason === 'host-busy'
      ? { sinceMs: readDeferredSince(healthFile) ?? atMs, load1: decision.load1, ncpu: decision.ncpu }
      : null;
    writeHealth(healthFile, {
      atMs: healthAtMs,
      report,
      last,
      // A deferral points at the next launchd StartInterval firing (30 min), not at the next
      // window: the night is still due and must be retried inside this window. The
      // landing-queue deferral is the same kind of wait as host-busy and is retried the same way.
      nextEligible: decision.action === 'run'
        ? healthAtMs
        : (decision.reason === 'host-busy' || decision.reason === 'landing-queue') ? atMs + 30 * 60 * 1000 : nextWindowStart(healthAtMs),
      deferred,
    });
    const alert = maybeNotify({ paths, state: report.state, detail: report.detail, runId: report.runId, nowMs: healthAtMs, notify });
    // The decision's landing reading rides on the tick result too, so a witness can see
    // that a night started because the depth was UNKNOWN rather than because the queue was empty.
    return { status: 'ok', action: decision.action, reason: decision.reason, ...('landing' in decision ? { landing: decision.landing } : {}), state: report.state, run, alerted: alert.notified, attempts: attempts.length, truncated };
  } finally { releaseLock(lock); }
}

// `tick --dry-run`: decide due/not-due and report the command a real tick WOULD run, with no
// lock, no attempts row, no health.json write and no spawn. Together with the installer's own
// --dry-run (which proves the unit names an existing script) this is how "the unit and the script
// agree" is proved without installing anything or running the suite.
function dryRunTick({
  paths, gatePath, now = Date.now, loadavg = () => os.loadavg()[0], cpus = () => os.cpus().length,
  exists = fs.existsSync,
} = {}) {
  if (!paths || typeof paths !== 'object' || typeof paths.root !== 'string' || typeof paths.home !== 'string') throw new Error('nightly schedule paths are invalid');
  const atMs = now();
  const last = lastReceiptView(readLastReceipt(paths).receipt);
  const attempts = readAttempts(path.join(paths.root, ATTEMPTS_FILE));
  const load1 = loadavg();
  const ncpu = cpus();
  const decision = decide({ nowMs: atMs, last, attempts, load1, ncpu });
  const { command, args } = gateCommand(gatePath);
  return {
    status: 'ok', dryRun: true, atMs, action: decision.action, reason: decision.reason,
    command, args, commandLine: [command, ...args].join(' '), gatePath, gateExists: exists(gatePath),
    attempts: attempts.length,
  };
}

function main(argv = process.argv.slice(2)) {
  const isTick = argv[0] === 'tick';
  const dryRun = isTick && argv.length === 2 && argv[1] === '--dry-run';
  if (!(argv.length === 1 ? isTick : dryRun)) {
    process.stderr.write('usage: nightly-schedule.js tick [--dry-run]\n');
    return 1;
  }
  const repoRoot = path.resolve(__dirname, '..');
  const paths = resolveNightlyPaths({ repoRoot });
  // A sibling in this script's own bin dir: tools/ in the source checkout, tools/ in the OSS export.
  const gatePath = path.join(__dirname, 'nightly-gate.sh');
  if (dryRun) {
    process.stdout.write(`${JSON.stringify(dryRunTick({ paths, gatePath }))}\n`);
    return 0;
  }
  // The real landing-queue depth reader, injected into the same seam a test uses. It is a
  // read-only queue read of THIS repository's landing root.
  const result = tick({ paths, gatePath, landingDepth: () => readLandingDepth({ cwd: repoRoot }) });
  process.stdout.write(`${result.status === SKIP_RUNNING ? SKIP_RUNNING : JSON.stringify(result)}\n`);
  return 0;
}

if (require.main === module) {
  try { process.exitCode = main(); }
  catch (error) {
    process.stderr.write(`[nightly-schedule] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  DUE_HOUR, DUE_MINUTE, MAX_ATTEMPTS_PER_WINDOW, LOG_TRUNCATE_BYTES, NOTIFY_DEDUPE_MS, SKIP_RUNNING,
  SCHEDULER_SILENT_MS, RUNNING_SILENT_MS, HEALTH_SCHEMA, LOAD_ADMIT_FACTOR, ADMISSION_DEADLINE_MS,
  ATTEMPTS_FILE, HEALTH_FILE, ALERTED_FILE, LOCK_DIRECTORY,
  windowStart, nextWindowStart, decide, health, readHealthSummary, tick, dryRunTick, runGate, gateCommand, spawnGate, notifyMacOS,
  landingDepthWaiting, readLandingDepth, ctmLandingModules, DEADLINE_EXIT_CODES, deadlineReason,
  acquireLock, releaseLock, readAttempts, readAlerted, truncateLogs, main,
};
