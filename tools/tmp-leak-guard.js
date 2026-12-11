'use strict';

// The shared-temp-dir leak guard.
//
// A full gate with TMPDIR=/tmp/x left an EMPTY directory
// /tmp/.git -- one level ABOVE os.tmpdir() -- behind. Two suites whose fixtures
// live under os.tmpdir() then saw a repository above them and failed for a
// reason that had nothing to do with the code under test: the shared temp dir
// is host state, and a leaked marker in it silently re-interprets every
// fixture that walks upward. The runners therefore record, at start, which
// markers exist DIRECTLY in os.tmpdir() and in its parent, and fail the run at
// the end (after every file finished, before the final exit) when one appeared
// during it. The leaked entry is NEVER deleted: the operator decides.
//
// The root is overridable for tests (CTM_TMP_LEAK_GUARD_ROOT, a sandbox
// standing in for os.tmpdir()), and CTM_TEST_HOST_TMPDIR (set by
// tools/lib-test-env.js adoptRunTmpRoot) is preferred over os.tmpdir() because a
// hermetic runner process re-points its own TMPDIR at a disposable run root --
// the leak this guards against is in the HOST temp dir.
//
// WP-tmp-leak-attribution (follow-up): the guard used to run in EVERY
// runner process, so a NESTED run (a copied runner started by a test file, e.g.
// tests-integration/test-impact-graph.test.js #11) blamed its own short run for a
// marker some OTHER concurrent test created and removed. Two changes:
//   1. only the TOP-LEVEL runner owns the guard -- it claims ownership in
//      CTM_TMP_LEAK_GUARD_OWNER (its own pid) before any test file launches, and a
//      runner that starts with someone else's pid there prints one line and checks
//      nothing;
//   2. the owner keeps a private window log (CTM_TMP_LEAK_GUARD_LOG) of every test
//      file's execution window, so a detection names the files whose window contains
//      the marker's creation instead of only saying "this run did it".

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Markers whose appearance in the shared temp dir changes how a fixture that
// walks upward is interpreted: VCS roots (.git/.hg/.svn) and the two project
// files a detector keys off.
const MARKERS = Object.freeze(['.git', '.hg', '.svn', 'package.json', '.ctm.json']);
const GUARD_ROOT_ENV = 'CTM_TMP_LEAK_GUARD_ROOT';
const HOST_TMPDIR_ENV = 'CTM_TEST_HOST_TMPDIR';
// Ownership: the pid of the ONE runner process that owns this run's guard.
const GUARD_OWNER_ENV = 'CTM_TMP_LEAK_GUARD_OWNER';
// The owner's window log (one JSON line per finished test file).
const GUARD_LOG_ENV = 'CTM_TMP_LEAK_GUARD_LOG';
// Every directory the guard creates -- and the only thing it may ever delete --
// carries this prefix, so cleanup can never reach a directory the guard did not
// make (the leaked marker itself is NEVER deleted; the operator decides).
const LOG_DIR_PREFIX = 'ctm-tmp-leak-guard-';
// A test file counts as "running then" when the marker's creation falls inside its
// window widened by this much on each side (scheduler/stat granularity).
const WINDOW_SLACK_MS = 2_000;
// One detection prints at most this many attributable files.
const MAX_WINDOW_LINES = 20;
const WINDOW_LOG_NAME = 'windows.jsonl';
// Indent every attribution line under its leak line (the leak line stays exactly
// as it was, so existing matchers keep working).
const ATTRIBUTION_PREFIX = '[tmp-leak-guard]   ';

// The HOST temp dir the guard watches: CTM_TEST_HOST_TMPDIR when a hermetic runner
// re-pointed its own TMPDIR (tools/lib-test-env.js adoptRunTmpRoot prefers it for exactly
// this reason), otherwise the system temp dir. CTM_TMP_LEAK_GUARD_ROOT is deliberately
// NOT consulted here: that env var is the test seam standing in for this directory, not
// the directory itself.
function hostTmpRoot(env = process.env) {
  const host = String(env[HOST_TMPDIR_ENV] || '').trim();
  return host ? path.resolve(host) : os.tmpdir();
}

function defaultRoot(env = process.env) {
  const override = String(env[GUARD_ROOT_ENV] || '').trim();
  if (override) return path.resolve(override);
  return hostTmpRoot(env);
}

// The two directories a leak can land in: the temp dir itself and its parent
// (a leaked marker lands exactly one level above os.tmpdir()).
function guardedDirs(root) {
  const resolved = path.resolve(root);
  const parent = path.dirname(resolved);
  return parent === resolved ? [resolved] : [resolved, parent];
}

function exists(fsImpl, file) {
  try {
    fsImpl.lstatSync(file);
    return true;
  } catch {
    return false; // expected: ENOENT is the normal case; an unreadable marker is reported as absent, never as a leak
  }
}

/**
 * Record which markers exist under the guarded dirs right now.
 *
 * @param {{root?: string, env?: object, fs?: object}} [options]
 * @returns {{root: string, present: string[]}} the snapshot newTmpMarkers() diffs
 */
function snapshotTmpMarkers(options = {}) {
  const fsImpl = options.fs || fs;
  const root = path.resolve(options.root || defaultRoot(options.env));
  const present = [];
  for (const dir of guardedDirs(root)) {
    for (const marker of MARKERS) {
      const file = path.join(dir, marker);
      if (exists(fsImpl, file)) present.push(file);
    }
  }
  return { root, present };
}

/**
 * Markers that did NOT exist in `before` and exist now.
 *
 * @param {{root?: string, present?: string[]}|string[]} before - a snapshotTmpMarkers() result
 * @param {{root?: string, env?: object, fs?: object}} [options]
 * @returns {string[]} absolute paths, newest state only
 */
function newTmpMarkers(before, options = {}) {
  const fsImpl = options.fs || fs;
  const known = new Set((Array.isArray(before) ? before : before?.present) || []);
  const root = path.resolve(options.root || (Array.isArray(before) ? null : before?.root) || defaultRoot(options.env));
  const leaked = [];
  for (const dir of guardedDirs(root)) {
    for (const marker of MARKERS) {
      const file = path.join(dir, marker);
      if (known.has(file)) continue;
      if (exists(fsImpl, file)) leaked.push(file);
    }
  }
  return leaked;
}

/** The pid that owns this run's guard, or null when no process claimed it. */
function guardOwnerPid(env = process.env) {
  const raw = String(env?.[GUARD_OWNER_ENV] ?? '').trim();
  if (!raw) return null;
  const pid = Number(raw);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

/**
 * True when this process is a NESTED runner: another process already owns the
 * guard, so this run takes no snapshot, performs no check and never blames itself
 * for the owner's run (the owner's window log has the whole picture).
 */
function isNestedGuardRun(env = process.env, pid = process.pid) {
  const owner = guardOwnerPid(env);
  return owner !== null && owner !== pid;
}

function nestedGuardLine(ownerPid) {
  return `[tmp-leak-guard] nested run (guard owned by pid ${ownerPid}): not checked here`;
}

/**
 * Claim the guard for THIS runner process, before any test file launches.
 *
 * The owner (a) exports CTM_TMP_LEAK_GUARD_OWNER=<its pid> and
 * CTM_TMP_LEAK_GUARD_LOG=<its private window log> into its own process.env, so
 * every test child and any nested runner inherits both, and (b) snapshots the
 * guarded dirs. A nested runner prints exactly one stderr line and returns
 * `nested: true` with `snapshot: null` -- its caller must then SKIP reporting.
 *
 * @param {{env?: object, pid?: number, fs?: object, write?: Function, hostTmpDir?: string}} [options]
 * @returns {{nested: boolean, ownerPid: number, snapshot: ?object, logPath: ?string, logDir: ?string}}
 */
function beginTmpLeakGuard(options = {}) {
  const env = options.env || process.env;
  const pid = Number.isSafeInteger(options.pid) ? options.pid : process.pid;
  const fsImpl = options.fs || fs;
  const write = options.write || ((line) => process.stderr.write(line));
  const owner = guardOwnerPid(env);
  // A dead owner (a stale value inherited from somewhere it should not have been) never
  // disables the guard: only a LIVE other process owns it.
  const alive = options.isAlive || ((candidate) => {
    try { process.kill(candidate, 0); return true; } catch (error) { return error.code === 'EPERM'; }
  });
  if (owner !== null && owner !== pid && alive(owner)) {
    write(`${nestedGuardLine(owner)}\n`);
    return { nested: true, ownerPid: owner, snapshot: null, logPath: null, logDir: null };
  }
  // The window log lives in the HOST temp dir (the guarded root), the one place
  // every attempt of this run -- in-process or spawned -- can append to.
  const base = path.resolve(options.hostTmpDir || defaultRoot(env));
  let logDir = null;
  let logPath = null;
  try {
    fsImpl.mkdirSync(base, { recursive: true });
    logDir = fsImpl.mkdtempSync(path.join(base, LOG_DIR_PREFIX));
    logPath = path.join(logDir, WINDOW_LOG_NAME);
    fsImpl.writeFileSync(logPath, '');
  } catch {
    // expected: an unusable host temp dir must not stop the run before it starts;
    // a detection then simply cannot attribute the creation to a file.
    logDir = null;
    logPath = null;
  }
  env[GUARD_OWNER_ENV] = String(pid);
  if (logPath) env[GUARD_LOG_ENV] = logPath;
  else delete env[GUARD_LOG_ENV];
  trackWindowLogDir(logPath, fsImpl);
  return { nested: false, ownerPid: pid, snapshot: snapshotTmpMarkers({ env }), logPath, logDir };
}

// Every window-log dir THIS process owns, removed when it exits normally. On the ordinary
// path reportTmpLeaks() already removes the owner's own dir; this covers the owner paths
// that never reach it -- a runner that exits before its first test file completed (a
// preflight/arg failure, where the owned dir holds an empty windows.jsonl) -- because
// process.exit() runs 'exit' listeners. It is the same
// LOG_DIR_PREFIX-checked removal, so it can never reach a directory the guard did not
// create, and a dir removed by the report is a no-op here. ONE listener per process, never
// one per guard call. A SIGKILLed owner still runs no hook; its dir is host litter like
// any other (the guard never touches a path it did not create).
const ownedWindowLogDirs = [];
let windowLogExitHookInstalled = false;

function trackWindowLogDir(logPath, fsImpl) {
  if (!logPath) return;
  ownedWindowLogDirs.push({ logPath, fsImpl });
  if (windowLogExitHookInstalled) return;
  windowLogExitHookInstalled = true;
  process.once('exit', () => {
    for (const entry of ownedWindowLogDirs) removeWindowLogDir(entry.logPath, entry.fsImpl);
  });
}

/**
 * Append one window line for a finished test file. Called by
 * tools/test-runner-adapter.js's onFileComplete(row), which serves BOTH runners
 * (CTM in-process, Memda through a subprocess that inherits the env).
 *
 * The window is the FILE's whole window -- first attempt's startedAt to the last
 * attempt's finishedAt -- because the printed attribution names a file, not a
 * retry. A diagnostic write error never fails the suite.
 *
 * @returns {boolean} whether a line was appended
 */
function recordFileWindow(row, env = process.env, options = {}) {
  const logPath = String(env?.[GUARD_LOG_ENV] || '').trim();
  if (!logPath) return false;
  const attempts = Array.isArray(row?.attempts) ? row.attempts : [];
  if (!attempts.length) return false;
  const record = {
    file: row.file ?? null,
    startedAt: attempts[0]?.startedAt ?? null,
    finishedAt: attempts[attempts.length - 1]?.finishedAt ?? null,
    pid: process.pid,
  };
  const fsImpl = options.fs || fs;
  try {
    fsImpl.appendFileSync(logPath, `${JSON.stringify(record)}\n`);
    return true;
  } catch {
    // expected: the window log is diagnostic only; a write error never fails the suite
    return false;
  }
}

function readWindowLog(logPath, fsImpl = fs) {
  if (!logPath) return [];
  let text;
  try {
    text = fsImpl.readFileSync(logPath, 'utf8');
  } catch {
    // expected: no window log (this process is not the owner, or it was removed already)
    return [];
  }
  const rows = [];
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object') rows.push(row);
    } catch {
      // expected: a torn or corrupt window line is diagnostic only
    }
  }
  return rows;
}

function windowContains(row, createdAtMs, slackMs = WINDOW_SLACK_MS) {
  const startedAt = Date.parse(row?.startedAt);
  const finishedAt = Date.parse(row?.finishedAt);
  if (!Number.isFinite(startedAt) || !Number.isFinite(finishedAt)) return false;
  return createdAtMs >= startedAt - slackMs && createdAtMs <= finishedAt + slackMs;
}

/** The marker's own creation time: birthtimeMs when the filesystem records one. */
function markerCreationTime(file, stat) {
  const st = stat(file);
  const birth = Number(st?.birthtimeMs);
  if (Number.isFinite(birth) && birth > 0) return { ms: birth, source: 'birth' };
  const ctime = Number(st?.ctimeMs);
  if (Number.isFinite(ctime) && ctime > 0) return { ms: ctime, source: 'ctime' };
  return null;
}

/** The attribution lines printed under one leak line (never a verdict of its own). */
function describeMarkerWindow(file, options = {}) {
  const fsImpl = options.fs || fs;
  const stat = options.stat || ((target) => fsImpl.statSync(target));
  let createdAt;
  try {
    createdAt = markerCreationTime(file, stat);
  } catch {
    // A marker another test created AND removed between detection and stat: this
    // run cannot have been the one that leaked it, but the run still fails.
    return [`${ATTRIBUTION_PREFIX}created ~(gone before stat); files running then: (unknown -- it vanished before it could be stat'ed)\n`];
  }
  if (!createdAt) {
    return [`${ATTRIBUTION_PREFIX}created ~(unknown); files running then: (unknown -- no usable creation time)\n`];
  }
  const lines = [`${ATTRIBUTION_PREFIX}created ~${new Date(createdAt.ms).toISOString()} (${createdAt.source}); files running then:\n`];
  if (!options.logPath) {
    return [...lines, `${ATTRIBUTION_PREFIX}no window log (${GUARD_LOG_ENV} unset): cannot tell which file of this run created it\n`];
  }
  const running = readWindowLog(options.logPath, fsImpl)
    .filter((row) => windowContains(row, createdAt.ms, options.slackMs ?? WINDOW_SLACK_MS))
    .sort((a, b) => (Date.parse(a.startedAt) - Date.parse(b.startedAt)) || String(a.file).localeCompare(String(b.file)));
  if (!running.length) {
    return [...lines, `${ATTRIBUTION_PREFIX}no test file of THIS run was running then -- a concurrent process (another phase or another run) created it\n`];
  }
  for (const row of running.slice(0, MAX_WINDOW_LINES)) {
    lines.push(`[tmp-leak-guard]     ${row.file} ${row.startedAt}..${row.finishedAt}\n`);
  }
  return lines;
}

/** Remove the owner's window-log directory -- the ONE thing the guard may delete. */
function removeWindowLogDir(logPath, fsImpl = fs) {
  if (!logPath) return;
  const dir = path.dirname(path.resolve(logPath));
  if (!path.basename(dir).startsWith(LOG_DIR_PREFIX)) return; // never delete anything else
  try {
    fsImpl.rmSync(dir, { recursive: true, force: true });
  } catch {
    // expected: best-effort cleanup of the guard's own diagnostic dir
  }
}

function formatLeakLine(file) {
  return `[tmp-leak-guard] ${file} did not exist before this run -- a test leaked it into the shared temp dir; it was NOT deleted (inspect it and remove it by hand)`;
}

/**
 * Print one line per leak and return the run's exit code (non-zero when any
 * leak was found). The caller assigns the return value to its exit code. This is
 * the OWNER's call only: a nested run skips it entirely (see beginTmpLeakGuard).
 */
// The one exemption: Codex's Linux sandbox protects `.git` under every
// writable root with `bwrap --tmpfs <root>/.git --remount-ro <root>/.git`. With /tmp bind-mounted
// read-write, that mount point is an EMPTY directory created in the HOST temp dir for the life of each
// sandboxed command (10-250 ms; left behind when the sandbox is killed). A gate whose TMPDIR is
// /tmp/x sees it in the PARENT it guards. Exempt is exactly that shape: a `.git` that is an empty
// DIRECTORY in the PARENT of the guarded root, or -- since CTM exports the HOST temp dir to every
// session (packages/ctm/lib/worker-tmp-root.js CTM_TEST_HOST_TMPDIR), so the guarded root IS
// the host temp dir -- directly in the guarded root when that root IS the host temp dir the guard
// resolved (hostTmpRoot(env); CTM_TMP_LEAK_GUARD_ROOT is a test seam, not the host temp dir). A
// non-empty one, a `.git` file, any other marker name, an empty `.git` in a per-run root that is not
// the host temp dir, and anything deeper still fail -- a real leaked repository is never exempt.
function isSandboxMountPoint(file, root, fsImpl = fs, env = process.env) {
  if (path.basename(file) !== '.git') return false;
  const dir = path.dirname(file);
  const resolvedRoot = path.resolve(root);
  const inParent = dir === path.dirname(resolvedRoot) && dir !== resolvedRoot;
  const inHostTmpRoot = dir === resolvedRoot && resolvedRoot === hostTmpRoot(env);
  if (!inParent && !inHostTmpRoot) return false;
  try {
    return fsImpl.lstatSync(file).isDirectory() && fsImpl.readdirSync(file).length === 0;
  } catch {
    return false; // expected: gone or unreadable -- not provably the mount-point shape, so it is reported
  }
}

function formatMountPointLine(file) {
  return `[tmp-leak-guard] ${file} is an EMPTY .git directory in the guarded host temp dir (or its parent): the Codex/bwrap sandbox mount-point shape (--tmpfs <writable root>/.git), not a test leak -- not counted`;
}

function reportTmpLeaks(before, options = {}) {
  const env = options.env || process.env;
  const fsImpl = options.fs || fs;
  const exitCode = Number.isInteger(options.exitCode) ? options.exitCode : 0;
  const write = options.write || ((line) => process.stderr.write(line));
  const found = newTmpMarkers(before, options);
  const root = path.resolve(options.root || (Array.isArray(before) ? null : before?.root) || defaultRoot(env));
  const leaked = [];
  for (const file of found) {
    if (isSandboxMountPoint(file, root, fsImpl, env)) write(`${formatMountPointLine(file)}\n`);
    else leaked.push(file);
  }
  const logPath = String(options.logPath || env[GUARD_LOG_ENV] || '').trim() || null;
  for (const file of leaked) {
    write(`${formatLeakLine(file)}\n`);
    for (const line of describeMarkerWindow(file, { ...options, fs: fsImpl, logPath, stat: options.stat })) write(line);
  }
  removeWindowLogDir(logPath, fsImpl);
  return leaked.length ? (exitCode || 1) : exitCode;
}

module.exports = {
  MARKERS,
  GUARD_ROOT_ENV,
  HOST_TMPDIR_ENV,
  GUARD_OWNER_ENV,
  GUARD_LOG_ENV,
  LOG_DIR_PREFIX,
  WINDOW_SLACK_MS,
  snapshotTmpMarkers,
  newTmpMarkers,
  formatLeakLine,
  formatMountPointLine,
  isSandboxMountPoint,
  reportTmpLeaks,
  guardOwnerPid,
  isNestedGuardRun,
  nestedGuardLine,
  beginTmpLeakGuard,
  recordFileWindow,
};
