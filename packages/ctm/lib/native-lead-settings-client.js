'use strict';

// The HOST controller for native mTLS settings preparation.
//
// This file is the only host-side piece, and it deliberately contains no cryptography and no
// settings parsing. It owns exactly three things the worker cannot:
//
//   1. the parent-known private resource LOCATOR. `crypto.randomBytes(16).toString('hex')` is
//      generated here, the attempt directory and the authority candidate are created here
//      EXCLUSIVELY and their device/inode/uid/mode captured here — all with asynchronous filesystem
//      calls — so a lost reply or a partial stamp is still cleanable by exact identity.
//   2. the short-lived settings INSPECTOR OS child, in its own process group, with a minimal
//      environment and the shared 15 s request budget. A worker-thread exit is not evidence that an
//      OS child exited, so this child is never owned by the worker.
//   3. the guarded cleanup that runs only AFTER quiescence is confirmed, using the captured identity,
//      the fixed file allowlist and `rmdir` — never a recursive delete, never a sibling.
//
// Lifetime rules this encodes:
//   * a prepared lease is UNCOMMITTED until `commit()` runs synchronously after a successful PTY
//     spawn; a failed spawn releases it.
//   * `release()` is idempotent and guarded. Its success is latched only AFTER the removal of this
//     lease's own files is VERIFIED; a cleanup that could not be completed keeps the obligation (and
//     the un-released state) rather than reporting a false success. Releasing a COMMITTED lease
//     is the normal-host-exit path and is explicitly allowed.
//   * `close()` cancels every in-flight preparation immediately and releases the UNCOMMITTED prepared
//     leases; committed and adopted leases keep their files, because a surviving host may still be
//     running.
//   * on abort the ORIGINAL pool promise handlers are kept: the client waits for the result/error AND
//     the pool's `preparationQuiesced` AGGREGATE fence — the ACTUAL host callback's settlement AND this
//     request's own worker-phase proof — before it touches a single file. If that aggregate cannot be
//     established — a MISSING fence or a REJECTED one, both UNKNOWN, never "confirmed exit" — the
//     cleanup obligation is RETAINED and reported rather than performed early.
//   * an ADOPTED lease is already committed and is not a new launch plan: it exposes its identity,
//     endpoint, receipt and `release()`, and its `applyToArgs()` declines. Its `release({removeFiles:
//     true})` removes exactly the files the WORKER verified at adoption time.
//
// Required shutdown order for the caller that wires this up later:
//
//   const closing = client.close();   // START cancellation; do NOT await yet
//   await pool.close();               // ask the pool to stop the writers the client is waiting on
//   await closing;                    // original outcomes + quiescence + guarded cleanup
//   await client.drain();             // retained obligations, if any, are visible here
//
// The client must not be awaited first: `close()` waits for the ORIGINAL pool promises, and those
// only settle once the pool has been asked to reject/terminate its workers. Awaiting it before
// `pool.close()` would wait on a writer nobody has asked to stop.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { killTree, signalGroup, attachedGroupOptions } = require('@memda/shared/platform/process-tree.js');

const { LAUNCH_PLAN_DEFAULT_REQUEST_TIMEOUT_MS } = require('./launch-plan-errors');
const { buildNativeLeadBaseUrl } = require('./native-lead-endpoint');
const { isWritableOnlyByOwner } = require('@memda/shared/owner-write-safety');
const {
  NATIVE_LEAD_TLS_CODES,
  LOOPBACK_ADDRESS,
  NATIVE_LEAD_AUTHORITY_FILE_NAME,
  NATIVE_LEAD_ATTEMPT_FILES,
  NATIVE_LEAD_OWNER_FILE_NAME,
  NATIVE_LEAD_OWNER_MAX_BYTES,
  validateNativeLeadOwner,
  isValidNativeLeadSettingsRef,
  nativeLeadTlsDir,
  nativeLeadAttemptDir,
  nativeLeadAuthorityCandidateDir,
  nativeLeadSettingsPath,
} = require('./native-lead-tls');
const {
  INSPECTOR_VERSION,
  MAX_INSPECTOR_DTO_BYTES,
  INSPECTOR_CONFLICT_KEYS,
  collectMinimalEnv,
  validateInspectorDto,
  isConflictingEnvValue,
} = require('./native-lead-settings-inspector');
const {
  replaceClaudeSettingsArg,
  projectClaudeSettingsArg,
  isClaudeRestrictedEnvironment,
} = require('./native-lead-settings-argv');

const NATIVE_LEAD_SETTINGS_CLIENT_CODES = Object.freeze({
  INPUT_INVALID: 'native_settings_client_input_invalid',
  POOL_REQUIRED: 'native_settings_pool_required',
  POOL_CLOSED: 'launch_plan_pool_closed',
  RESERVE_FAILED: 'native_settings_reserve_failed',
  INSPECTION_UNAVAILABLE: 'inspection_unavailable',
  INSPECTION_OUTPUT_TOO_LARGE: 'native_settings_inspector_output_too_large',
  INSPECTION_FAILED: 'native_settings_inspector_failed',
  INSPECTION_CLEANUP_UNPROVEN: 'native_settings_inspector_cleanup_unproven',
  ADOPTED_NOT_LAUNCHABLE: 'native_settings_adopted_not_launchable',
  CLEANUP_DEFERRED: 'native_settings_cleanup_deferred',
  STALE_OWNER: 'native_settings_stale_owner',
  LAUNCH_ABORTED: 'launch_aborted',
  RELEASED: 'native_settings_lease_released',
  ARGV_AMBIGUOUS: 'native_settings_argv_ambiguous',
});

// The fixed temp-name allowlist. The worker publishes `<fixed name>.tmp` (see
// lib/native-lead-settings.js) and the host may remove exactly those.
const NATIVE_LEAD_TEMP_NAMES = Object.freeze(NATIVE_LEAD_ATTEMPT_FILES.map((name) => `${name}.tmp`));

// The only file names this module will ever unlink inside a reservation. Anything else in one of
// these directories is not ours, and an unexpected entry is a refusal — never a recursive delete.
const NATIVE_LEAD_ATTEMPT_REMOVABLE = Object.freeze([...NATIVE_LEAD_ATTEMPT_FILES, ...NATIVE_LEAD_TEMP_NAMES]);
const NATIVE_LEAD_CANDIDATE_REMOVABLE = Object.freeze([
  NATIVE_LEAD_AUTHORITY_FILE_NAME,
  `${NATIVE_LEAD_AUTHORITY_FILE_NAME}.tmp`,
]);

class NativeLeadSettingsClientError extends Error {
  constructor(code) {
    super(`native lead settings client failed: ${code}`);
    this.name = 'NativeLeadSettingsClientError';
    this.code = code;
  }
}

function _fail(code) {
  throw new NativeLeadSettingsClientError(code);
}

function _isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function _codeOf(error, fallback) {
  if (error && typeof error === 'object' && typeof error.code === 'string' && error.code) return error.code;
  return fallback;
}

// --- host-side path/identity helpers (asynchronous only) ---------------------------------------

// ENOENT is ABSENCE; every other lstat failure (EACCES, ELOOP, EIO …) is UNKNOWN, and unknown must
// never be read as "already removed".
async function _lstatDetailed(target) {
  try {
    return { status: 'ok', stat: await fs.promises.lstat(target) };
  } catch (error) {
    if (error && error.code === 'ENOENT') return { status: 'absent' };
    return { status: 'unknown', code: (error && error.code) || 'unknown' };
  }
}

function _identityOf(stat, dirPath) {
  return {
    path: dirPath,
    dev: Number(stat.dev),
    ino: Number(stat.ino),
    uid: Number(stat.uid),
    mode: Number(stat.mode),
  };
}

function _sameCapturedIdentity(stat, identity) {
  return Number(stat.dev) === Number(identity.dev)
    && Number(stat.ino) === Number(identity.ino)
    && Number(stat.uid) === Number(identity.uid)
    && Number(stat.mode) === Number(identity.mode);
}

async function _identityState(identity) {
  if (!identity || typeof identity.path !== 'string' || !path.isAbsolute(identity.path)) return 'unknown';
  const detailed = await _lstatDetailed(identity.path);
  if (detailed.status === 'absent') return 'absent';
  if (detailed.status !== 'ok') return 'unknown';
  if (detailed.stat.isSymbolicLink() || !detailed.stat.isDirectory()) return 'replaced';
  return _sameCapturedIdentity(detailed.stat, identity) ? 'match' : 'replaced';
}

// Create and re-validate one GENERATED ancestor chain below `dataDir`.
//
// Every generated segment must be a real directory (never a symlink), owned by this uid, with no
// group/other permission bit. The original `dataDir` itself is only required to be a real directory:
// it may be a user- or system-owned location, and this module never chmods it. An EXISTING
// generated segment with the wrong mode/owner is a refusal, not a chmod.
async function _ensureGeneratedDirAsync(dirPath, dataDir) {
  const relative = path.relative(dataDir, dirPath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.RESERVE_FAILED);
  }
  const base = await _lstatDetailed(dataDir);
  // The ORIGINAL application root is never chmod'd and is not required to be 0700 — a real
  // install may hand this a 0755 directory. What is required is a real directory owned by this uid
  // that no other user can write, because group/other write is what would let someone replace a
  // generated descendant underneath the reservation.
  if (base.status !== 'ok'
      || base.stat.isSymbolicLink()
      || !base.stat.isDirectory()
      || (typeof process.getuid === 'function' && Number(base.stat.uid) !== process.getuid())
      || !isWritableOnlyByOwner(base.stat)) {
    _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.RESERVE_FAILED);
  }
  let current = dataDir;
  for (const segment of relative.split(path.sep)) {
    if (!segment || segment === '.' || segment === '..') _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.RESERVE_FAILED);
    current = path.join(current, segment);
    try {
      await fs.promises.mkdir(current, { mode: 0o700 });
    } catch (error) {
      // EEXIST is the only tolerable failure here, and the segment is still validated below.
      if (error?.code !== 'EEXIST') _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.RESERVE_FAILED);
    }
    const detailed = await _lstatDetailed(current);
    if (detailed.status !== 'ok'
        || detailed.stat.isSymbolicLink()
        || !detailed.stat.isDirectory()
        || (typeof process.getuid === 'function' && Number(detailed.stat.uid) !== process.getuid())
        || (Number(detailed.stat.mode) & 0o077) !== 0) {
      _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.RESERVE_FAILED);
    }
  }
  return current;
}

// Exclusive creation, so a ref collision is a refusal rather than an adoption of someone else's
// container. The captured identity is what the later guarded cleanup and the worker's descriptor
// check both use.
//
// The reserving parent then holds a read-only directory FileHandle (stored in `sink[key]`) for
// as long as the identity is relied on. dev+ino alone is unsound on ext4 (a removed directory's inode
// number is reused by the next mkdir), but an inode with an open fd cannot be freed.
async function _reserveEmptyDirAsync(dirPath, sink, key) {
  try {
    await fs.promises.mkdir(dirPath, { mode: 0o700 });
  } catch {
    // EEXIST (or anything else): never adopt, never delete, never retry with a different name.
    _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.RESERVE_FAILED);
  }
  let handle = null;
  try {
    handle = await fs.promises.open(
      dirPath,
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | (fs.constants.O_NOFOLLOW || 0),
    );
  } catch {
    _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.RESERVE_FAILED);
  }
  sink[key] = handle; // owned by the reservation from here, so every unwind path closes it
  const detailed = await _lstatDetailed(dirPath);
  const opened = await handle.stat();
  if (detailed.status !== 'ok'
      || detailed.stat.isSymbolicLink()
      || !detailed.stat.isDirectory()
      || Number(opened.dev) !== Number(detailed.stat.dev)
      || Number(opened.ino) !== Number(detailed.stat.ino)
      || (typeof process.getuid === 'function' && Number(detailed.stat.uid) !== process.getuid())
      || (Number(detailed.stat.mode) & 0o077) !== 0) {
    _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.RESERVE_FAILED);
  }
  return _identityOf(detailed.stat, dirPath);
}

/**
 * The guarded cleanup of ONE captured reservation directory.
 *
 * Order is identity first, then ONLY fixed names, then a non-recursive `rmdir`. Every descendant must
 * be a current-uid 0600 regular file that is not a symlink; an unknown lstat failure, a replaced
 * directory, an unsafe entry or a failed unlink is reported as "not removed" instead of being
 * retried or worked around. An ALREADY ABSENT captured directory counts as removed — the
 * exact resource is verifiably not there.
 *
 * @returns {Promise<{removed:boolean, alreadyGone?:boolean, reason?:string}>}
 */
async function _removeReservedDirGuarded(identity, names) {
  if (!identity || typeof identity.path !== 'string' || !path.isAbsolute(identity.path)) {
    return { removed: false, reason: 'invalid-identity' };
  }
  const state = await _identityState(identity);
  if (state === 'absent') return { removed: true, alreadyGone: true };
  if (state !== 'match') return { removed: false, reason: state === 'replaced' ? 'replaced' : 'unknown' };
  for (const name of names) {
    const filePath = path.join(identity.path, name);
    const detailed = await _lstatDetailed(filePath);
    if (detailed.status === 'absent') continue;
    if (detailed.status !== 'ok') return { removed: false, reason: 'unknown-entry' };
    if (detailed.stat.isSymbolicLink() || !detailed.stat.isFile()) return { removed: false, reason: 'unsafe-entry' };
    if (typeof process.getuid === 'function' && Number(detailed.stat.uid) !== process.getuid()) {
      return { removed: false, reason: 'unsafe-entry-owner' };
    }
    if ((Number(detailed.stat.mode) & 0o777) !== 0o600) return { removed: false, reason: 'unsafe-entry-mode' };
    if (name === NATIVE_LEAD_OWNER_FILE_NAME && Number(detailed.stat.size) > NATIVE_LEAD_OWNER_MAX_BYTES + 1) {
      return { removed: false, reason: 'owner-stamp-too-large' };
    }
    try {
      await fs.promises.unlink(filePath);
    } catch {
      return { removed: false, reason: 'unlink-failed' };
    }
  }
  // Re-verified immediately before the rmdir: the directory could have been replaced while the files
  // above were being unlinked.
  const recheck = await _identityState(identity);
  if (recheck === 'absent') return { removed: true, alreadyGone: true };
  if (recheck !== 'match') return { removed: false, reason: recheck === 'replaced' ? 'replaced' : 'unknown' };
  try {
    await fs.promises.rmdir(identity.path);
  } catch {
    return { removed: false, reason: 'rmdir-failed' };
  }
  return { removed: true };
}

// --- the inspector child ----------------------------------------------------------------------

function _defaultSpawnInspector(execPath, args, options) {
  return spawn(execPath, args, options);
}

// The child's search path is DERIVED, never inherited: the absolute directory of the
// interpreter being run, plus the platform's system directories. A caller-supplied PATH, a
// NODE_OPTIONS/NODE_PATH, a preload variable or a credential never reaches the helper.
function _trustedPath(execPath, platform) {
  const dirs = [];
  if (typeof execPath === 'string' && path.isAbsolute(execPath)) dirs.push(path.dirname(execPath));
  if (platform === 'win32') return dirs.join(path.delimiter);
  for (const dir of ['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']) {
    if (!dirs.includes(dir)) dirs.push(dir);
  }
  return dirs.join(path.delimiter);
}

// Signal ONLY the process group this client created. Never CTM's own group, never an unrelated PID.
//
// The group is signalled ONLY while the ANCHOR (the inspector child that holds the group open by
// keeping its stdin task alive until this client says it is done) is still alive. A process-group id is
// reusable once the group is empty, and an inherited pipe can be held open by a descendant AFTER the
// direct child exits — so a "remembered" negative PGID is never signalled once the anchor is gone.
// `anchorAlive:false` is reported as UNPROVEN rather than silently treated as clean.
//
// @returns {{signalled:boolean, ownershipProven:boolean}}
function _killOwnedGroup(child, { anchorAlive = true, platform = process.platform } = {}) {
  if (!child || typeof child.pid !== 'number' || child.pid <= 0) return { signalled: false, ownershipProven: true };
  if (!anchorAlive) return { signalled: false, ownershipProven: false };
  // win32 has no group signal; the seam's tree kill (`taskkill /T /F`) is the stop. POSIX
  // signals the owned group only (killTree's pid fallback could hit a reused pid after EPERM): ESRCH =
  // the group is empty, exactly the proof wanted; any other failure (EPERM) leaves ownership UNPROVEN.
  if (platform === 'win32') { killTree(child.pid, { signal: 'SIGKILL', platform }); return { signalled: true, ownershipProven: true }; }
  const group = signalGroup(child.pid, { signal: 'SIGKILL', platform });
  if (group.ok) return { signalled: true, ownershipProven: true };
  const ownershipProven = group.code === 'ESRCH';
  if (ownershipProven && child.exitCode === null && child.signalCode === null) {
    try {
      child.kill('SIGKILL');
    } catch { /* expected: the owned group signal above is the teardown; this single-process fallback is best-effort, and the child's own exit event — or the explicit unproven-teardown outcome — is what the join waits on. */ }
  }
  return { signalled: false, ownershipProven };
}

// Release THIS process's own read/write handles on a child it has already decided not to trust. A
// descendant that inherited the pipe ends can otherwise keep the join below pending indefinitely
// Only ever called after a cancel/deadline/overflow, where the DTO is unusable anyway.
function _releaseOwnPipes(child) {
  for (const stream of [child && child.stdout, child && child.stderr, child && child.stdin]) {
    if (!stream || typeof stream.destroy !== 'function') continue;
    try {
      stream.destroy();
    } catch {
      /* expected: releasing OUR OWN read/write handles is best-effort; the join below (or the explicit unknown-teardown outcome) is what proves the tree. */
    }
  }
}

// The ONE static typed error for "this helper's tree could not be PROVEN gone". It
// carries the `cleanupUnproven` marker the pool's host fence reads, so an unproven teardown can never be
// turned into an ordinary resolved proof — and it never quotes a path, a PID or a PEM.
function _cleanupUnprovenError() {
  const error = new NativeLeadSettingsClientError(NATIVE_LEAD_SETTINGS_CLIENT_CODES.INSPECTION_CLEANUP_UNPROVEN);
  error.cleanupUnproven = true;
  return error;
}

/**
 * One bounded inspection in its own process group, spoken over a NEWLINE-FRAMED, ANCHORED protocol:
 *
 *   * the child is handed a MINIMAL environment (target settings-location selectors plus a DERIVED
 *     trusted PATH) and ONE bounded request line on stdin — its stdin is deliberately left OPEN;
 *   * the child answers with exactly ONE bounded line on stdout and then stays ANCHORED on its open
 *     stdin, which is what keeps the owned process group provably non-empty;
 *   * this client reads that one line, decides, and only THEN closes the child's stdin, which is the
 *     completion signal the anchor is waiting for. The join covers the child's own exit and its pipes.
 *
 * Cancellation/overflow/deadline signals the owned GROUP exactly once, while the anchor is still alive,
 * and releases this process's own handles; an anchor that exited early is never signalled through a
 * remembered PGID and is reported as an unproven teardown instead.
 *
 * `deadlineMs: 0` means "the caller owns the deadline" (the admitted path passes the POOL's signal and
 * timer); the default keeps the single existing 15 s budget for direct callers. No retry policy.
 */
async function runNativeLeadSettingsInspector(input) {
  const {
    execPath,
    inspectorPath,
    cwd,
    launchEnv,
    envConflictKeys,
    settingSources,
    signal,
    deadlineMs = LAUNCH_PLAN_DEFAULT_REQUEST_TIMEOUT_MS,
    spawnInspector = _defaultSpawnInspector,
    platform = process.platform,
  } = input || {};
  // A platform without an owned process-group teardown cannot prove that a descendant is gone, so it
  // fails inspection rather than pretending a child exit covers the tree.
  if (platform === 'win32') _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.INSPECTION_UNAVAILABLE);
  if (typeof execPath !== 'string' || !path.isAbsolute(execPath)) _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.INSPECTION_UNAVAILABLE);
  if (typeof inspectorPath !== 'string' || !path.isAbsolute(inspectorPath)) _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.INSPECTION_UNAVAILABLE);
  // An already-aborted caller never spawns a helper at all.
  if (signal && signal.aborted) _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.LAUNCH_ABORTED);

  const childEnv = collectMinimalEnv(launchEnv);
  childEnv.PATH = _trustedPath(execPath, platform);
  const request = {
    version: INSPECTOR_VERSION,
    cwd: typeof cwd === 'string' && cwd ? cwd : process.cwd(),
    ...(Array.isArray(settingSources) ? { settingSources } : {}),
    // Presence of a conflict key in the original environment, as DATA — never its value.
    envConflictKeys: Array.isArray(envConflictKeys) ? envConflictKeys.slice() : [],
  };

  let child;
  try {
    child = spawnInspector(execPath, [inspectorPath], {
      cwd: request.cwd,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      // POSIX: a fresh process group, so teardown can signal the child AND its descendants while the
      // anchor keeps that group non-empty (attachedGroupOptions() is exactly that on
      // POSIX, and adds windowsHide where a detached child would otherwise open a console).
      ...attachedGroupOptions({ platform }),
    });
  } catch {
    _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.INSPECTION_FAILED);
  }

  const MAX_LINE_BYTES = MAX_INSPECTOR_DTO_BYTES + 1;
  let lineSeen = false;
  let lineOverflow = false;
  let stderrBytes = 0;
  let deadlineExpired = false;
  let abortSeen = false;
  let exited = false;
  let anchorExitedEarly = false;
  let spawnError = null;
  let completionSignalled = false;
  let groupSignalled = false;
  let ownershipUnproven = false;
  // The child's OWN lifecycle is part of the join. A process that has not exited is not
  // quiescent, however many of its pipes have closed (a helper that closes its own stdout while it
  // keeps running is exactly the case an exit-only or pipe-only join gets wrong).
  let resolveProcessExited;
  const processExited = new Promise((resolve) => { resolveProcessExited = resolve; });
  // The EXPLICIT UNKNOWN outcome. When this process's owned teardown can no longer be PROVEN
  // (a group kill that fails, e.g. EPERM), there is nothing left to wait for — the helper may never
  // exit — so the join below must be raced against this one-shot signal instead of hanging forever. It
  // is NOT a false "exit resolved" and it starts no new timer and sends no further signal.
  let resolveUnknownTeardown;
  const unknownTeardown = new Promise((resolve) => { resolveUnknownTeardown = resolve; });

  // The join covers BOTH the two OUTPUT PIPES and the child's own lifecycle — a failed
  // spawn emits `error` and `close` without ever emitting `exit`, so pipes alone would resolve while a
  // spawned helper was still alive, and `exit` alone would hang on a spawn that never happened.
  // Listeners are attached IMMEDIATELY, and a stream that is already closed (or absent) resolves at
  // once instead of hanging.
  const streamClosed = (stream) => new Promise((resolve) => {
    if (!stream || stream.destroyed || stream.closed) {
      resolve();
      return;
    }
    stream.once('close', resolve);
  });
  // A stream 'error' (EPIPE on a dead child's stdin, ECONNRESET on a pipe) must never surface as an
  // unhandled event: the outcome is already decided by the lifecycle flags below.
  if (child.stdin && typeof child.stdin.on === 'function') child.stdin.on('error', () => {});
  if (child.stdout && typeof child.stdout.on === 'function') child.stdout.on('error', () => {});
  if (child.stderr && typeof child.stderr.on === 'function') child.stderr.on('error', () => {});

  const signalOwnedGroupOnce = () => {
    if (groupSignalled) return;
    groupSignalled = true;
    // Ownership is only proven while the anchor is alive; after an early anchor exit the remembered
    // PGID is never signalled and the teardown is UNPROVEN.
    const outcome = _killOwnedGroup(child, { anchorAlive: !exited && !spawnError });
    if (!outcome.ownershipProven && !spawnError) {
      ownershipUnproven = true;
      resolveUnknownTeardown();
    }
  };

  const cancelOwned = () => {
    // The CONTROLLED completion signal, and the only place stdin is closed on a cancel path: the anchor
    // then exits by itself, so no remembered PGID is needed for it.
    completionSignalled = true;
    signalOwnedGroupOnce();
    _releaseOwnPipes(child);
  };

  /* deadline-exempt: at most ONE timer exists, and it is the caller's budget (the pool's existing 15 s
     request deadline for direct callers; the pool's own enqueue timer for admitted work). No retry, no
     second budget. */
  const timer = deadlineMs > 0
    ? setTimeout(() => { deadlineExpired = true; cancelOwned(); }, deadlineMs)
    : null;
  if (timer && typeof timer.unref === 'function') timer.unref();

  const killOnAbort = () => {
    abortSeen = true;
    cancelOwned();
  };
  if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', killOnAbort, { once: true });
  // Re-checked AFTER registration: an abort that landed between the entry check and this listener must
  // not leave a helper running until the deadline.
  if (signal && signal.aborted) killOnAbort();

  // ONE bounded, newline-framed line. The cap is applied BEFORE any copy: a chunk is sliced to the
  // remaining budget and the retained buffer never exceeds MAX+1 BYTES (never JS characters), so a huge
  // chunk is never duplicated into memory first. An over-cap read is a refusal, not a truncation.
  const firstLine = new Promise((resolve) => {
    let received = Buffer.alloc(0);
    let settled = false;
    const settle = (value, { overflow = false } = {}) => {
      if (settled) return;
      settled = true;
      if (overflow) lineOverflow = true;
      detach();
      resolve(value);
    };
    // ONE idempotent settlement shared by data/end/close/error/cancel, installed before any cancellation
    // can fire: destroying our read end emits `close` (not `end`), and an already-closed stream must not
    // be able to miss the listeners.
    const onData = (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = MAX_LINE_BYTES - received.length;
      // The cap is applied BEFORE any copy. Only the bytes that can still belong to THIS one
      // frame are retained — an unbounded chunk is never concatenated first — and the frame ends at the
      // first newline INSIDE those retained bytes, so nothing after the frame is copied either.
      const head = remaining > 0 && buf.length > remaining ? buf.subarray(0, remaining) : buf;
      if (remaining > 0) {
        const newline = head.indexOf(0x0a);
        if (newline !== -1) {
          lineSeen = true;
          // Under the explicit ONE-frame contract, trailing bytes in this same chunk are discarded, not
          // retained and not parsed: the frame is complete.
          const frame = received.length === 0
            ? head.subarray(0, newline)
            : Buffer.concat([received, head.subarray(0, newline)]);
          drainRest(child.stdout);
          settle(frame.toString('utf8'));
          return;
        }
      }
      if (buf.length > remaining) {
        // No newline anywhere inside the retained budget: a refusal, never a truncation.
        cancelOwned();
        settle(null, { overflow: true });
        return;
      }
      received = received.length === 0 ? Buffer.from(head) : Buffer.concat([received, head]);
    };
    const onEndOrClose = () => { settle(null); };
    const onStreamError = () => { cancelOwned(); settle(null); };
    // Once THIS frame has been taken, everything else on our read end is DISCARDED — bounded (no
    // chunk is retained, parsed or echoed) and, just as importantly, it keeps a verbose helper from
    // blocking on a full pipe while the join below waits for its real exit.
    const drainRest = (stream) => {
      if (!stream || typeof stream.on !== 'function') return;
      try {
        stream.on('data', () => {});
        if (typeof stream.resume === 'function') stream.resume();
      } catch {
        /* expected: the stream is already gone, so there is nothing left to drain; the join still proves the child lifecycle. */
      }
    };
    const detach = () => {
      const stream = child.stdout;
      if (!stream || typeof stream.off !== 'function') return;
      stream.off('data', onData);
      stream.off('end', onEndOrClose);
      stream.off('close', onEndOrClose);
      stream.off('error', onStreamError);
    };
    if (!child.stdout) {
      // No stdout at all (a spawn failure): the failure path below decides; never hang here.
      settle(null);
      return;
    }
    if (child.stdout.destroyed || child.stdout.closed) {
      // Already closed: settle at once rather than waiting for an event that has already fired.
      settle(null);
      return;
    }
    child.stdout.on('data', onData);
    child.stdout.on('end', onEndOrClose);
    child.stdout.on('close', onEndOrClose);
    child.stdout.on('error', onStreamError);
  });


  if (child.stderr) {
    child.stderr.on('data', (chunk) => {
      // Bounded and discarded: the host never surfaces a child's own error text, which can quote a
      // settings path or a value.
      const size = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
      stderrBytes = Math.min(64 * 1024, stderrBytes + size);
    });
  }
  child.on('error', (error) => {
    // A spawn failure has NO owned tree (no pid): it is a plain failure, not an unproven teardown.
    spawnError = error || new Error('inspector spawn failed');
    // A confirmed failed-before-spawn NEVER emits `exit`; its own `error` is the end of that lifecycle,
    // and the pipes closing right after complete the join. A child that already HAD a pid is a
    // different case: its lifecycle ends at `exit`, never at an unrelated `error` event.
    if (!child.pid) resolveProcessExited();
    cancelOwned();
    _releaseOwnPipes(child);
  });
  child.on('exit', () => {
    exited = true;
    // Release OUR handles: after the anchor is gone the join must not wait on a pipe a descendant could
    // hold open. `completionSignalled` records whether the exit was the controlled one we asked for.
    if (!completionSignalled) anchorExitedEarly = true;
    _releaseOwnPipes(child);
    resolveProcessExited();
  });
  const joined = Promise.all([
    streamClosed(child.stdout),
    streamClosed(child.stderr),
    processExited,
  ]);
  joined.catch(() => { /* expected: this handler only prevents an unhandled rejection; the join's outcome is read by the race below and by the lifecycle flags. */ });
  try {
    // The request line is written WITHOUT ending stdin: the child stays anchored on it until we decide.
    child.stdin.write(`${JSON.stringify(request)}\n`);
  } catch {
    cancelOwned();
  }

  const line = await firstLine;
  // CONTROLLED COMPLETION is claimed ONLY when a decision frame actually ARRIVED. An EOF /
  // `close` with no frame — an abrupt exit, a killed helper, a destroyed read end — is never proof the
  // anchor finished the agreed protocol, whatever order the events arrived in; marking it controlled
  // first retroactively labelled an unexpected exit as if this client had asked for it.
  const frameReceived = line !== null;
  if (frameReceived) completionSignalled = true;
  // Closing the anchor's stdin is still the completion signal it is waiting for (a no-op on a helper
  // that is already gone).
  try {
    child.stdin.end();
  } catch {
    /* expected: the anchor is already gone, so the completion signal is a no-op; the join below is what proves the tree is gone. */
  }

  // Await the REAL join OR the explicit unknown outcome — never a timer, never a re-kill. The child's own
  // lifecycle listeners stay attached either way, so a late exit is still observed.
  await Promise.race([joined, unknownTeardown]);
  if (timer) clearTimeout(timer);
  if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', killOnAbort);
  void stderrBytes;

  if (spawnError) _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.INSPECTION_FAILED);
  if (anchorExitedEarly || ownershipUnproven) {
    // The anchor exited before this client signalled completion, so ownership of whatever remains in the
    // group is UNKNOWN: nothing is signalled through a remembered PGID and the caller retains an
    // inspection cleanup obligation.
    throw _cleanupUnprovenError();
  }
  if (abortSeen || (signal && signal.aborted)) _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.LAUNCH_ABORTED);
  if (deadlineExpired) _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.INSPECTION_UNAVAILABLE);
  if (lineOverflow) _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.INSPECTION_OUTPUT_TOO_LARGE);
  if (!frameReceived) {
    // The pipes closed (and, per the join above, the process is gone) with NO decision frame and with no
    // cancellation from this side: the anchor's completion is UNKNOWN, never a controlled success.
    throw _cleanupUnprovenError();
  }
  // SUCCESS requires a controlled, successful PROCESS exit — `exited` is implied by the join
  // above, and a signalled/non-zero exit is a refusal, not a quiescent helper.
  if (!exited || child.exitCode !== 0) _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.INSPECTION_UNAVAILABLE);
  let dto;
  try {
    dto = JSON.parse(line.trim());
  } catch {
    _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.INSPECTION_UNAVAILABLE);
  }
  // Host-side validation: the DTO is bounded, versioned and enum-closed before it is used, and a
  // malformed field is a refusal rather than a coerced default.
  try {
    return validateInspectorDto(dto);
  } catch {
    _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.INSPECTION_UNAVAILABLE);
  }
}

// --- client -----------------------------------------------------------------------------------

function _validateEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || !endpoint) _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.INPUT_INVALID);
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.INPUT_INVALID);
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== LOOPBACK_ADDRESS || parsed.pathname !== '/native-lead/v1') {
    _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.INPUT_INVALID);
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.INPUT_INVALID);
  // One canonical spelling only: exactly the grammar lib/native-lead-endpoint.js builds.
  if (endpoint !== buildNativeLeadBaseUrl({ port })) _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.INPUT_INVALID);
  return endpoint;
}

// One cancellable signal per preparation: the caller's signal AND this client's own close() both
// abort it. No AbortSignal cloning, no protocol change — a host-side controller only.
function _combineWithCallerSignal(callerSignal) {
  const controller = new AbortController();
  let detach = () => {};
  if (callerSignal && typeof callerSignal === 'object') {
    if (callerSignal.aborted) {
      controller.abort();
    } else if (typeof callerSignal.addEventListener === 'function') {
      const listener = () => controller.abort();
      callerSignal.addEventListener('abort', listener, { once: true });
      // Detached once the preparation settles: this client must not keep a listener (and therefore a
      // reference to its own controller) on a caller-owned signal for the caller's whole lifetime.
      detach = () => {
        try {
          callerSignal.removeEventListener('abort', listener);
        } catch {
          /* expected: the caller's signal went away with its owner, so there is no listener left to detach and nothing to report. */
        }
      };
    }
  }
  return { controller, detach };
}

/**
 * @param {{pool:object, dataDir:string, inspectorPath:string, execPath?:string,
 *          spawnInspector?:Function, randomRef?:Function, platform?:string}} options
 */
function createNativeLeadSettingsClient(options = {}) {
  const pool = options.pool;
  const dataDir = options.dataDir;
  const inspectorPath = options.inspectorPath;
  const execPath = options.execPath || process.execPath;
  const spawnInspector = options.spawnInspector || _defaultSpawnInspector;
  const randomRef = options.randomRef || (() => crypto.randomBytes(16).toString('hex'));
  const platform = options.platform || process.platform;
  if (!pool || typeof pool.prepare !== 'function') _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.POOL_REQUIRED);
  if (typeof dataDir !== 'string' || !dataDir) _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.INPUT_INVALID);
  if (typeof inspectorPath !== 'string' || !inspectorPath) _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.INPUT_INVALID);

  const leases = new Set(); // every lease handed out, until its release is VERIFIED
  const tracked = new Set(); // every in-flight preparation, from its reservation onward
  const adoptions = new Set(); // every in-flight adoption, joined by close() too
  const obligations = new Map(); // retained cleanup obligations, keyed for stable reporting
  const reservations = new Set(); // every reservation holding directory handles, until closed
  const obligationKeys = new Map(); // reservation -> Set<key>, so a LATER verified cleanup clears them
  let obligationSequence = 0;
  let closed = false;
  let closePromise = null;

  function _retainObligation(record) {
    obligationSequence += 1;
    const key = `${record.kind}:${obligationSequence}`;
    const obligation = Object.freeze({ key, ...record });
    obligations.set(key, obligation);
    return obligation;
  }

  function _retainObligationFor(reservation, record) {
    const obligation = _retainObligation(record);
    if (!reservation) return obligation;
    let keys = obligationKeys.get(reservation);
    if (!keys) {
      keys = new Set();
      obligationKeys.set(reservation, keys);
    }
    keys.add(obligation.key);
    return obligation;
  }

  // A cleanup that is later VERIFIED clears the obligations it previously reported: the retained list
  // is "what is still outstanding", not "what ever went wrong".
  function _releaseObligationsFor(reservation) {
    const keys = obligationKeys.get(reservation);
    if (!keys) return;
    for (const key of keys) obligations.delete(key);
    obligationKeys.delete(reservation);
  }

  // The parent-known reservation: exclusive directories plus the descriptor the worker must verify.
  //
  // Both generated PARENT chains are created first — including `native-lead-tls/` itself, whose
  // absence made a candidate reservation impossible — and every descriptor is captured the moment its
  // exclusive creation succeeds, so a later failure unwinds exactly the parts this call created and
  // nothing else.
  async function _reserve({ owner, settingsRef }) {
    const attemptDir = nativeLeadAttemptDir({ dataDir, owner, settingsRef });
    const authorityCandidateDir = nativeLeadAuthorityCandidateDir({ dataDir, settingsRef });
    const reservation = {
      settingsRef,
      attemptDir,
      authorityCandidateDir,
      descriptor: { attempt: null, authorityCandidate: null },
      handles: { attempt: null, authorityCandidate: null }, // parent-side only, never serialized
    };
    reservations.add(reservation);
    try {
      await _ensureGeneratedDirAsync(path.dirname(attemptDir), dataDir);
      await _ensureGeneratedDirAsync(nativeLeadTlsDir({ dataDir }), dataDir);
      reservation.descriptor.attempt = await _reserveEmptyDirAsync(attemptDir, reservation.handles, 'attempt');
      reservation.descriptor.authorityCandidate = await _reserveEmptyDirAsync(authorityCandidateDir, reservation.handles, 'authorityCandidate');
      // The <= 4 KiB owner/ref stamp is written BEFORE dispatch, so a lost reply or a partial worker
      // write still leaves a directory whose identity this client can clean by exact match.
      const stamp = `${JSON.stringify({ version: 1, owner: { ...owner }, settingsRef, fingerprint: null })}\n`;
      if (Buffer.byteLength(stamp, 'utf8') > NATIVE_LEAD_OWNER_MAX_BYTES + 1) {
        _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.RESERVE_FAILED);
      }
      try {
        await fs.promises.writeFile(path.join(attemptDir, NATIVE_LEAD_OWNER_FILE_NAME), stamp, { mode: 0o600, flag: 'wx' });
      } catch {
        _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.RESERVE_FAILED);
      }
      return reservation;
    } catch (error) {
      // Unwind EXACTLY what was created above — a partially reserved candidate, a partially written
      // stamp, or both — and never touch an EEXIST resource this call did not create.
      //
      // The outcome is OBSERVED, not discarded. This flow has no returned reservation,
      // so a guarded cleanup that could not be VERIFIED would otherwise lose the obligation entirely —
      // and a missing/unproven identity must never be invented as "nothing was created".
      const outcome = await _cleanupOrRetain(reservation, { kind: 'partial-reservation', settingsRef });
      if (!outcome.cleaned) {
        // The teardown is UNPROVEN: the pool's own host fence must reject so the capacity is
        // quarantined rather than reused, and the retained obligation above is the durable
        // record of what is still outstanding.
        const deferred = new NativeLeadSettingsClientError(NATIVE_LEAD_SETTINGS_CLIENT_CODES.CLEANUP_DEFERRED);
        deferred.cleanupUnproven = true;
        throw deferred;
      }
      if (error instanceof NativeLeadSettingsClientError) throw error;
      _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.RESERVE_FAILED);
    }
  }

  // Idempotent: each handle is detached before it is closed, so it is closed exactly once.
  async function _closeReservationHandles(reservation) {
    const handles = reservation && reservation.handles;
    if (!handles) return;
    for (const name of Object.keys(handles)) {
      const handle = handles[name];
      handles[name] = null;
      if (handle) await handle.close().catch(() => { /* expected: a directory fd close cannot lose data; the handle is detached either way */ });
    }
  }

  // The guarded cleanup of one reservation. The authority CANDIDATE directory is normally already
  // gone (the worker removes its own link on success), so an absent candidate is not an obligation.
  async function _cleanupReservation(reservation) {
    const descriptor = (reservation && reservation.descriptor) || {};
    const attempt = descriptor.attempt
      ? await _removeReservedDirGuarded(descriptor.attempt, NATIVE_LEAD_ATTEMPT_REMOVABLE)
      : { removed: true, alreadyGone: true };
    const candidate = descriptor.authorityCandidate
      ? await _removeReservedDirGuarded(descriptor.authorityCandidate, NATIVE_LEAD_CANDIDATE_REMOVABLE)
      : { removed: true, alreadyGone: true };
    if (attempt.removed && candidate.removed) {
      // Closed only AFTER the verified removal: the open fd is what kept the guarded check honest.
      await _closeReservationHandles(reservation);
      reservations.delete(reservation);
      return { cleaned: true };
    }
    return {
      cleaned: false,
      code: NATIVE_LEAD_SETTINGS_CLIENT_CODES.CLEANUP_DEFERRED,
      reasons: [attempt.reason, candidate.reason].filter(Boolean),
    };
  }

  async function _cleanupOrRetain(reservation, extra = {}) {
    const outcome = await _cleanupReservation(reservation);
    if (outcome.cleaned) {
      _releaseObligationsFor(reservation);
      return outcome;
    }
    _retainObligationFor(reservation, {
      kind: extra.kind || 'reservation',
      code: outcome.code,
      settingsRef: extra.settingsRef || (reservation && reservation.settingsRef) || '',
      attemptDir: (reservation && reservation.descriptor && reservation.descriptor.attempt
        ? reservation.descriptor.attempt.path
        : ''),
      reasons: outcome.reasons,
    });
    return outcome;
  }

  function _envConflictKeys(env) {
    if (!_isPlainObject(env)) return [];
    const present = [];
    for (const key of INSPECTOR_CONFLICT_KEYS) {
      const value = env[key];
      // The name list is value-free; only the "is this actually a conflict / a disable" CLASS
      // is decided here (e.g. `NODE_TLS_REJECT_UNAUTHORIZED=1` is the SECURE setting and is not one).
      if (isConflictingEnvValue(key, value)) present.push(key);
    }
    return present;
  }

  async function _inspect({ cwd, env, settingSources, signal, deadlineMs }) {
    try {
      return await runNativeLeadSettingsInspector({
        execPath,
        inspectorPath,
        cwd,
        launchEnv: env,
        envConflictKeys: _envConflictKeys(env),
        settingSources,
        signal,
        // The admitted path passes 0: the POOL's single enqueue timer is the one deadline covering
        // queue + host + worker, so no second budget is started here.
        ...(deadlineMs === 0 ? { deadlineMs: 0 } : {}),
        spawnInspector,
        platform,
      });
    } catch (error) {
      if (error && error.cleanupUnproven === true) {
        // The helper tree could not be proven gone: the obligation is RETAINED and reported instead of
        // being silently discarded with the failure.
        _retainObligation({
          kind: 'inspector-teardown',
          code: NATIVE_LEAD_SETTINGS_CLIENT_CODES.INSPECTION_CLEANUP_UNPROVEN,
          inspectorPath,
        });
      }
      throw error;
    }
  }

  // The attempt directory a retained obligation belongs to, for reporting only — never used to resolve
  // a path, only to name the resource a caller must still account for.
  function _attemptDirOf(reservation) {
    return reservation && reservation.descriptor && reservation.descriptor.attempt
      ? reservation.descriptor.attempt.path
      : '';
  }

  function _operationCodeOf(error) {
    if (error && typeof error === 'object' && typeof error.operationCode === 'string' && error.operationCode) {
      return error.operationCode;
    }
    if (error && typeof error === 'object' && typeof error.code === 'string' && error.code) return error.code;
    return 'launch_plan_failed';
  }

  function _preparedLease({ result, reservation, settingsPath, envProjection, originalSource }) {
    const state = { committed: false, released: false, releasing: null };
    // The ORIGINAL semantic projection, captured before inspection. It is IMMUTABLE by construction
    // (`projectClaudeSettingsArg` returns a frozen projection with a copied+frozen source list),
    // so the lease carries that very capture instead of a re-derived copy: `applyToArgs` compares against
    // IT, unconditionally, and a caller cannot widen or re-point the source set.
    const lease = {
      kind: 'native-lead-settings',
      launchArgs: result.launchArgs,
      receipt: result.receipt,
      fingerprint: result.fingerprint,
      settingsRef: result.settingsRef,
      endpoint: result.endpoint,
      descriptor: reservation.descriptor,
      settingsPath,
      originalSource,
      isCommitted: () => state.committed,
      isReleased: () => state.released,
      /**
       * Pure: re-locate the effective `--settings` source against the argv actually being spawned,
       * require the SAME original effective source, and replace only those tokens. It never reads
       * settings and never discards a late model/effort edit — the comparison is deliberately
       * positional-agnostic while staying exact on presence, raw value and the source/restriction
       * projection.
       */
      applyToArgs(candidateArgs) {
        if (state.released) return { ok: false, code: NATIVE_LEAD_SETTINGS_CLIENT_CODES.RELEASED };
        try {
          return {
            ok: true,
            ...replaceClaudeSettingsArg(candidateArgs, {
              settingsPath,
              expectedSource: originalSource,
              env: envProjection,
            }),
          };
        } catch (error) {
          return { ok: false, code: _codeOf(error, NATIVE_LEAD_SETTINGS_CLIENT_CODES.ARGV_AMBIGUOUS) };
        }
      },
      /** Transfers the files to a LIVE host. Synchronous by contract (runs after a successful spawn). */
      commit() {
        if (state.released) return false;
        state.committed = true;
        return true;
      },
      /**
       * Idempotent, guarded cleanup — and valid after `commit()` too, because a committed host that
       * exits normally releases exactly like an uncommitted one. Concurrent calls are coalesced, and
       * the released latch is set only once removal is VERIFIED.
       */
      async release() {
        if (state.releasing) return state.releasing;
        state.releasing = (async () => {
          if (state.released) return { ok: true, alreadyReleased: true };
          const outcome = await _cleanupOrRetain(reservation, { kind: 'prepared-lease', settingsRef: result.settingsRef });
          if (!outcome.cleaned) return { ok: false, code: outcome.code };
          state.released = true;
          state.committed = false;
          leases.delete(lease);
          return { ok: true, filesRemoved: true };
        })();
        try {
          return await state.releasing;
        } finally {
          state.releasing = null;
        }
      },
    };
    leases.add(lease);
    return lease;
  }

  // The cleanup identity of an ADOPTED attempt comes from the WORKER's own verified tuple
  // (attemptDir/dev/ino in the receipt), re-checked here against the live directory: never a
  // caller-supplied descriptor, and never a broad delete.
  async function _adoptedCleanupIdentity(result) {
    const receipt = (result && result.receipt) || null;
    const cleanup = (result && result.cleanup) || null;
    const attemptDir = cleanup && typeof cleanup.attemptDir === 'string' ? cleanup.attemptDir : null;
    const dir = attemptDir || (receipt && receipt.attemptDir);
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) return null;
    const expectedDev = cleanup ? cleanup.dev : receipt && receipt.dev;
    const expectedIno = cleanup ? cleanup.ino : receipt && receipt.ino;
    const detailed = await _lstatDetailed(dir);
    if (detailed.status === 'absent') return { gone: true };
    if (detailed.status !== 'ok') return null;
    const stat = detailed.stat;
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    if (Number(stat.dev) !== Number(expectedDev) || Number(stat.ino) !== Number(expectedIno)) return null;
    // The worker already proved the generated ancestors, the directory's uid/mode and its fixed
    // files. Re-proved here on the live object so a directory replaced or widened after adoption is
    // refused rather than deleted through.
    if (cleanup) {
      if (typeof process.getuid === 'function' && Number(cleanup.uid) !== process.getuid()) return null;
      if ((Number(cleanup.mode) & 0o077) !== 0) return null;
    }
    if (typeof process.getuid === 'function' && Number(stat.uid) !== process.getuid()) return null;
    if ((Number(stat.mode) & 0o077) !== 0) return null;
    return { identity: _identityOf(stat, dir) };
  }

  function _adoptedLease(result) {
    const state = { released: false, filesRemoved: false, removing: null };
    const lease = {
      kind: 'native-lead-settings-adopted',
      launchArgs: null,
      receipt: result.receipt,
      fingerprint: result.fingerprint,
      settingsRef: result.settingsRef,
      endpoint: result.endpoint,
      settingsPath: (result.receipt && result.receipt.settingsPath) || '',
      isCommitted: () => true,
      isReleased: () => state.released,
      /**
       * An adopted lease is NOT a new launch plan: it names files a LIVE host is already using, so
       * there is no argv to edit. A new spawn always prepares a fresh ref/config snapshot.
       */
      applyToArgs() {
        return { ok: false, code: NATIVE_LEAD_SETTINGS_CLIENT_CODES.ADOPTED_NOT_LAUNCHABLE };
      },
      commit() {
        return false;
      },
      /**
       * By default an adopted lease releases only the LEASE: its files belong to a surviving host.
       * `removeFiles` is the explicit normal-exit path, and it removes exactly the files the worker
       * verified at adoption time — so the lifecycle is always able to discharge the obligation
       * instead of reporting a silent no-op.
       */
      async release({ removeFiles = false } = {}) {
        if (state.removing) return state.removing;
        state.removing = (async () => {
          if (!removeFiles) {
            const wasReleased = state.released;
            state.released = true;
            leases.delete(lease);
            return wasReleased
              ? { ok: true, alreadyReleased: true, filesRetained: true }
              : { ok: true, filesRetained: true };
          }
          if (state.filesRemoved) return { ok: true, alreadyReleased: true, filesRemoved: true };
          const resolved = await _adoptedCleanupIdentity(result);
          if (!resolved) {
            _retainObligation({
              kind: 'adopted-lease',
              code: NATIVE_LEAD_SETTINGS_CLIENT_CODES.CLEANUP_DEFERRED,
              settingsRef: result.settingsRef,
              attemptDir: (result.receipt && result.receipt.attemptDir) || '',
              reasons: ['identity-unverified'],
            });
            return { ok: false, code: NATIVE_LEAD_SETTINGS_CLIENT_CODES.CLEANUP_DEFERRED };
          }
          if (resolved.gone) {
            state.filesRemoved = true;
            state.released = true;
            leases.delete(lease);
            return { ok: true, filesRemoved: true, alreadyReleased: state.released };
          }
          const outcome = await _removeReservedDirGuarded(resolved.identity, NATIVE_LEAD_ATTEMPT_REMOVABLE);
          if (!outcome.removed) {
            _retainObligation({
              kind: 'adopted-lease',
              code: NATIVE_LEAD_SETTINGS_CLIENT_CODES.CLEANUP_DEFERRED,
              settingsRef: result.settingsRef,
              attemptDir: resolved.identity.path,
              reasons: [outcome.reason].filter(Boolean),
            });
            return { ok: false, code: NATIVE_LEAD_SETTINGS_CLIENT_CODES.CLEANUP_DEFERRED };
          }
          state.filesRemoved = true;
          state.released = true;
          leases.delete(lease);
          return { ok: true, filesRemoved: true };
        })();
        try {
          return await state.removing;
        } finally {
          state.removing = null;
        }
      },
    };
    leases.add(lease);
    return lease;
  }

  /**
   * The HOST phase of one preparation: the private reservation and the bounded inspector child.
   *
   * It runs INSIDE the pool's admission — the pool has already reserved a slot for this request — so the
   * host phase is bounded by the pool's real width and shares its SINGLE enqueue deadline. Its signal is
   * the pool's, and `deadlineMs: 0` means no second timer is started here.
   */
  async function _hostPhase(ctx, flow) {
    const { input, launchArgs, endpoint, owner, settingsRef, originalSource, launchEnv } = flow;
    const reservation = await _reserve({ owner, settingsRef });
    flow.host.reservation = reservation;
    flow.record.reservation = reservation;
    const inspection = await _inspect({
      cwd: input.cwd,
      env: launchEnv,
      // The NORMALIZED projection, so `--setting-sources ''`/a restricted launch inspects an EMPTY set
      // rather than falling back to the CLI's default-all.
      settingSources: originalSource.settingSources,
      signal: ctx.signal,
      deadlineMs: 0,
    });
    // Re-checked AFTER the awaited inspection and BEFORE the worker spec is returned. A
    // caller that aborted (or an owner that went stale) while the inspector ran must never be posted to
    // a worker; the pool aborts `ctx.signal` on caller abort, retirement and close, and an ORDINARY
    // rejection still proves this callback ended, so the caller's aggregate fence stays satisfiable.
    if (ctx.signal && ctx.signal.aborted) {
      throw new NativeLeadSettingsClientError(NATIVE_LEAD_SETTINGS_CLIENT_CODES.LAUNCH_ABORTED);
    }
    if (typeof input.isCurrent === 'function' && !input.isCurrent()) {
      throw new NativeLeadSettingsClientError(NATIVE_LEAD_SETTINGS_CLIENT_CODES.STALE_OWNER);
    }
    // The serializable spec the pool posts — built only after the host phase is complete.
    return {
      operation: 'native-lead-settings',
      launchArgs,
      endpoint,
      owner: { ...owner },
      dataDir,
      cwd: typeof input.cwd === 'string' ? input.cwd : '',
      env: _isPlainObject(input.env) ? { ...input.env } : {},
      descriptor: reservation.descriptor,
      settingsRef,
      inspection,
      // The SAME captured projection travels to the worker so its own argv rewrite is checked against
      // the source the host inspected.
      expectedSource: originalSource,
      settingSources: originalSource.settingSources,
      restricted: originalSource.restricted,
    };
  }

  /**
   * Settle this preparation's HOST-OWNED resources exactly once: either they are handed to a live lease
   * (`keepFiles`) or they are released with the guarded cleanup. A release that cannot be VERIFIED keeps
   * the obligation (reported, never silently dropped) and is surfaced to the caller as an unknown
   * teardown — the pool withholds the capacity on the same fact.
   */
  async function _finishHostPhase(host, { keepFiles }) {
    if (host.settled) return host.proven;
    host.settled = true;
    if (keepFiles || !host.reservation) {
      host.proven = true;
      return true;
    }
    const outcome = await _cleanupOrRetain(host.reservation, {
      kind: 'prepared-lease',
      settingsRef: host.reservation.settingsRef,
    });
    host.proven = !!outcome.cleaned;
    return host.proven;
  }

  /**
   * The pool's AGGREGATE fence for a host-phase request: the ACTUAL host-callback
   * settlement AND this request's own worker-phase proof. The pool owns both facts — this client only
   * WAITS on the promise the pool attached to its own rejection.
   *
   * A MISSING aggregate is UNKNOWN, never a satisfied one: falling back to `workerQuiesced` here would
   * turn "the pool never told me its host phase ended" into a licence to delete files, which is exactly
   * the false-quiescence class this fence exists to remove. A REJECTED aggregate is UNKNOWN too.
   */
  async function _preparationQuiescence(error) {
    const fence = error && typeof error === 'object' ? error.preparationQuiesced : null;
    if (!fence || typeof fence.then !== 'function') return false;
    try {
      await fence;
      return true;
    } catch {
      return false;
    }
  }

  async function _runPrepare(flow) {
    const { input, launchArgs, endpoint, owner, settingsRef, record, envProjection, originalSource, host } = flow;
    const settingsPath = nativeLeadSettingsPath({ dataDir, owner, settingsRef });

    // The ORIGINAL pool promise is kept (never `Promise.race`d away): on abort the client still waits
    // for the worker's outcome AND its quiescence fence before touching any file. The host phase runs
    // inside this request through `beforeDispatch`, so the pool's admission bounds it too.
    const poolPromise = pool.prepare({
      // Static, serializable fields only. The descriptor and the inspection DTO are produced by the host
      // phase and returned as part of the spec the pool posts.
      operation: 'native-lead-settings',
      launchArgs,
      endpoint,
      owner: { ...owner },
      dataDir,
      cwd: typeof input.cwd === 'string' ? input.cwd : '',
      env: _isPlainObject(input.env) ? { ...input.env } : {},
      settingsRef,
    }, {
      lane: 'interactive',
      signal: record.controller.signal,
      // HOST-ONLY: never sent to a worker.
      beforeDispatch: (ctx) => _hostPhase(ctx, flow),
    });

    let result = null;
    let failure = null;
    try {
      result = await poolPromise;
    } catch (error) {
      failure = error;
    }

    if (failure) {
      // Order is FORCED: the pool's aggregate fence is awaited FIRST, and only a PROVEN
      // aggregate — the ACTUAL host callback ended AND this request's worker phase is over — may be
      // followed by the guarded cleanup. Nothing here waits on a fence this client itself fulfils, so
      // there is no cycle to deadlock on.
      const quiesced = await _preparationQuiescence(failure);
      if (!quiesced) {
        // Unknown preparation quiescence (missing OR rejected aggregate): retain and REPORT the
        // obligation instead of racing a writer. The pool withholds this capacity on its own record of
        // the same fact.
        host.settled = true; // this side has DECIDED: retain, never delete
        _retainObligation({
          kind: 'reservation',
          code: NATIVE_LEAD_SETTINGS_CLIENT_CODES.CLEANUP_DEFERRED,
          settingsRef,
          attemptDir: _attemptDirOf(host.reservation),
          reasons: ['preparation-quiescence-unknown'],
        });
        return {
          ok: false,
          code: NATIVE_LEAD_SETTINGS_CLIENT_CODES.CLEANUP_DEFERRED,
          operationCode: _operationCodeOf(failure),
        };
      }
      const cleaned = await _finishHostPhase(host, { keepFiles: false });
      if (!cleaned) {
        // The writer is provably done, but this attempt's own files could not be VERIFIED gone: the
        // obligation stays retained and reported (never a false success).
        return {
          ok: false,
          code: NATIVE_LEAD_SETTINGS_CLIENT_CODES.CLEANUP_DEFERRED,
          operationCode: _operationCodeOf(failure),
        };
      }
      return { ok: false, code: _operationCodeOf(failure) };
    }
    if (record.controller.signal.aborted) {
      // The pool resolved this request, which means its host callback had settled AND its worker had
      // posted its terminal message — both writers are provably done before anything is removed.
      await _finishHostPhase(host, { keepFiles: false });
      return { ok: false, code: NATIVE_LEAD_SETTINGS_CLIENT_CODES.LAUNCH_ABORTED };
    }
    if (typeof input.isCurrent === 'function' && !input.isCurrent()) {
      await _finishHostPhase(host, { keepFiles: false });
      return { ok: false, code: NATIVE_LEAD_SETTINGS_CLIENT_CODES.STALE_OWNER };
    }
    // SUCCESS: the files belong to the (uncommitted) lease, so the host phase hands them over rather than
    // releasing them; closing the client later releases exactly that lease.
    await _finishHostPhase(host, { keepFiles: true });
    if (!host.reservation) {
      // Unreachable for the real pool (which only resolves after the host phase returned its spec), but a
      // misbehaving injected pool must never turn into a lease with no reserved files.
      return { ok: false, code: NATIVE_LEAD_SETTINGS_CLIENT_CODES.RESERVE_FAILED };
    }
    return {
      ok: true,
      lease: _preparedLease({ result, reservation: host.reservation, settingsPath, envProjection, originalSource }),
    };
  }

  async function prepare(input = {}) {
    if (closed) return { ok: false, code: NATIVE_LEAD_SETTINGS_CLIENT_CODES.POOL_CLOSED };
    const launchArgs = Array.isArray(input.launchArgs) ? input.launchArgs.slice() : null;
    if (!launchArgs) _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.INPUT_INVALID);
    for (const token of launchArgs) if (typeof token !== 'string') _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.INPUT_INVALID);
    const endpoint = _validateEndpoint(input.endpoint);
    let validatedOwner;
    try {
      validatedOwner = validateNativeLeadOwner(input.owner);
    } catch (error) {
      return { ok: false, code: _codeOf(error, NATIVE_LEAD_TLS_CODES.OWNER_INVALID) };
    }
    const callerSignal = input.signal || null;
    if (callerSignal && callerSignal.aborted) return { ok: false, code: NATIVE_LEAD_SETTINGS_CLIENT_CODES.LAUNCH_ABORTED };
    if (typeof input.isCurrent === 'function' && !input.isCurrent()) {
      return { ok: false, code: NATIVE_LEAD_SETTINGS_CLIENT_CODES.STALE_OWNER };
    }
    const launchEnv = _isPlainObject(input.env) ? input.env : {};

    // The ORIGINAL effective settings/source projection is captured HERE — before any
    // inspection, reservation or spawn — and is what the lease later requires.
    const envProjection = Object.freeze(
      isClaudeRestrictedEnvironment(launchEnv) ? { CLAUDE_CODE_RESTRICTED: '1' } : {},
    );
    let originalSource;
    try {
      // The projector already returns an IMMUTABLE capture — frozen at the top level, with a
      // copied+frozen `settingSources` — so this client never re-derives or re-freezes the projection it
      // compares against, and the lease's `expectedSource` is the very object captured here.
      originalSource = projectClaudeSettingsArg(launchArgs, { env: envProjection });
    } catch (error) {
      return { ok: false, code: _codeOf(error, NATIVE_LEAD_SETTINGS_CLIENT_CODES.ARGV_AMBIGUOUS) };
    }

    const settingsRef = randomRef();
    if (!isValidNativeLeadSettingsRef(settingsRef)) _fail(NATIVE_LEAD_SETTINGS_CLIENT_CODES.RESERVE_FAILED);

    const combined = _combineWithCallerSignal(callerSignal);
    const record = {
      controller: combined.controller,
      settingsRef,
      reservation: null,
      inflight: null,
    };
    // The HOST phase's own state. There is NO client-declared execution fence here: the
    // pool owns the proof of actual execution because the fence it uses is the REAL `beforeDispatch`
    // promise it calls. This object only carries what THIS side owns — the private reservation captured
    // the moment its exclusive creation succeeded, and whether it has been disposed of yet.
    const host = { reservation: null, settled: false, proven: false };
    // Tracked BEFORE the first await (including the reservation), so close() can cancel and join the
    // ENTIRE preparation — never only its tail.
    tracked.add(record);

    const run = _runPrepare({
      input,
      launchArgs,
      endpoint,
      owner: validatedOwner,
      settingsRef,
      record,
      envProjection,
      originalSource,
      launchEnv,
      host,
    });
    record.inflight = run;
    try {
      return await run;
    } finally {
      // Defensive net: every publishable path settles the host phase already, so this only fires if the
      // flow itself threw before it could decide. The obligation is then RETAINED and REPORTED — never
      // silently deleted, because nothing on this path proved the writer had finished.
      if (!host.settled && host.reservation) {
        _retainObligation({
          kind: 'reservation',
          code: NATIVE_LEAD_SETTINGS_CLIENT_CODES.CLEANUP_DEFERRED,
          settingsRef,
          attemptDir: _attemptDirOf(host.reservation),
          reasons: ['preparation-flow-aborted'],
        });
      }
      combined.detach();
      tracked.delete(record);
    }
  }

  async function adopt(input = {}) {
    if (closed) return { ok: false, code: NATIVE_LEAD_SETTINGS_CLIENT_CODES.POOL_CLOSED };
    const settingsRef = input.settingsRef;
    if (!isValidNativeLeadSettingsRef(settingsRef)) {
      return { ok: false, code: NATIVE_LEAD_TLS_CODES.REF_INVALID };
    }
    if (typeof input.fingerprint !== 'string') return { ok: false, code: 'native_settings_adopt_failed' };
    // An adoption is a READ-ONLY verification, but it still publishes a lease, so its lifecycle is
    // tracked exactly like a preparation's: close() cancels and JOINS it, and publication is fenced after
    // the await. Nothing on any failure path deletes a survivor's files.
    const combined = _combineWithCallerSignal(input.signal || null);
    const record = { controller: combined.controller, inflight: null };
    adoptions.add(record);
    const run = (async () => {
      let result;
      try {
        result = await pool.prepare({
          operation: 'adopt-native-lead-settings',
          dataDir,
          owner: { ...input.owner },
          fingerprint: input.fingerprint,
          settingsRef,
        }, { lane: 'interactive', signal: record.controller.signal });
      } catch (error) {
        // A failed adoption NEVER deletes a survivor: nothing on this path touches the filesystem.
        return { ok: false, code: _operationCodeOf(error) };
      }
      // Fenced AFTER the await: a close/abort/stale owner that landed while the worker verified the
      // durable tuple must not produce a live adopted lease.
      if (closed) return { ok: false, code: NATIVE_LEAD_SETTINGS_CLIENT_CODES.POOL_CLOSED };
      if (record.controller.signal.aborted) {
        return { ok: false, code: NATIVE_LEAD_SETTINGS_CLIENT_CODES.LAUNCH_ABORTED };
      }
      if (typeof input.isCurrent === 'function' && !input.isCurrent()) {
        return { ok: false, code: NATIVE_LEAD_SETTINGS_CLIENT_CODES.STALE_OWNER };
      }
      return { ok: true, lease: _adoptedLease(result) };
    })();
    record.inflight = run;
    try {
      return await run;
    } finally {
      combined.detach();
      adoptions.delete(record);
    }
  }

  /**
   * Start cancellation and join everything this client started.
   *
   * Cancellation happens IMMEDIATELY (before the first await), so an in-flight inspector child is
   * signalled and a preparation that reaches its post-pool abort check can no longer publish a lease.
   * The ORIGINAL pool promises are then awaited, which is why the caller must ask the POOL to stop
   * (`pool.close()`) rather than awaiting this first (see the module comment).
   *
   * UNCOMMITTED prepared leases are released; committed prepared leases and adopted leases keep their
   * files, because a surviving host may still be running.
   */
  function close() {
    if (closePromise) return closePromise;
    closed = true;
    for (const record of tracked) record.controller.abort();
    for (const record of adoptions) record.controller.abort();
    closePromise = (async () => {
      const inflight = Array.from(tracked, (record) => (record.inflight || Promise.resolve()).catch(() => undefined));
      // Read-only adoptions are joined too, and their ORIGINAL outcomes are awaited.
      const adopting = Array.from(adoptions, (record) => (record.inflight || Promise.resolve()).catch(() => undefined));
      await Promise.all([...inflight, ...adopting]);
      // Every publication path re-checks the aborted signal, so no lease can appear after the snapshot
      // below — a single pass is therefore complete, and a committed host is never touched.
      const uncommitted = Array.from(leases).filter((lease) => lease.kind === 'native-lead-settings' && !lease.isCommitted());
      await Promise.all(uncommitted.map((lease) => lease.release().catch(() => undefined)));
      // Handles of reservations with no outstanding obligation are closed; retained obligations keep theirs.
      for (const reservation of reservations) {
        if (!obligationKeys.has(reservation)) await _closeReservationHandles(reservation);
      }
      return { ok: obligations.size === 0, obligations: Array.from(obligations.values()) };
    })();
    return closePromise;
  }

  /**
   * Await the cleanup that `close()` started and report what could NOT be proven.
   *
   * It never initiates a cancellation of its own: starting one here would mean waiting on a writer the
   * pool has not been asked to stop.
   */
  async function drain() {
    if (closePromise) await closePromise;
    return { ok: obligations.size === 0, obligations: Array.from(obligations.values()) };
  }

  return {
    prepare,
    adopt,
    close,
    drain,
    pendingObligations: () => Array.from(obligations.values()),
    leases: () => Array.from(leases).map((lease) => ({
      kind: lease.kind,
      settingsRef: lease.settingsRef,
      fingerprint: lease.fingerprint,
      endpoint: lease.endpoint,
      committed: lease.isCommitted(),
      released: lease.isReleased(),
      settingsPath: lease.settingsPath,
    })),
  };
}

module.exports = {
  NATIVE_LEAD_SETTINGS_CLIENT_CODES,
  NATIVE_LEAD_TEMP_NAMES,
  NativeLeadSettingsClientError,
  createNativeLeadSettingsClient,
  runNativeLeadSettingsInspector,
};
