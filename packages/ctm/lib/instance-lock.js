'use strict';

// The ONE
// single-instance guard. A Unix-domain socket `listen()`ed on `<dataDir>/ctm-instance.sock` is an
// exclusive, death-detectable process lock with no native dependency: `bind()` fails EADDRINUSE
// while a holder lives, and the kernel drops the file's claim the instant that holder dies. Node has
// no flock in core, so this is the adaptation.
//
// A second CTM on the SAME dataDir must not bind its TCP port at all: it exits `INSTANCE_LOCK_EXIT`
// (EX_TEMPFAIL, 75), so a service manager with `Restart=on-failure` backs off instead of fighting the
// holder for the port. A stale socket (the holder was SIGKILLed and left the file behind) is
// reclaimed: `connect()` to it answers ECONNREFUSED/ENOENT, which is proof no process holds it, so the
// file is unlinked and the bind retried once.
//
// The holder answers exactly one line — `{"pid":N,"build":"…","startedAt":"…"}` — to any connection
// and closes it, so a losing acquirer can name the pid it collided with.
//
// No raw process.env read here (tools/flag-lint.js): the CTM_INSTANCE_LOCK flag is read through
// lib/env-flags.js, and this module never decides on its own whether the lock is armed.

const nodeNet = require('node:net');
const nodeFs = require('node:fs');
const nodeOs = require('node:os');
const nodePath = require('node:path');
const nodeCrypto = require('node:crypto');
const { chmodPortable, OWNER_FILE_MODE } = require('@memda/shared/platform/secure-fs.js');
// The repo's one synchronous start-token reader (Linux `/proc/<pid>/stat` field 22; darwin one `ps -o
// lstart=`). Same seam lib/restart-inhibitors.js uses to tell a REUSED pid from the holder it recorded.
const procInfo = require('@memda/shared/platform/proc-info');

// EX_TEMPFAIL (sysexits.h): "a temporary failure; the user is invited to retry". The service manager
// retries later; the holder is named in the boot log (the exit-75-under-Restart case).
const INSTANCE_LOCK_EXIT = 75;

// The socket file inside the data dir. Kept as a module constant so the boot log line and the tests
// name the same thing.
const INSTANCE_LOCK_NAME = 'ctm-instance.sock';

// The `sun_path` field is 104 bytes on macOS/BSD and 108 on Linux, NUL included. 104 is the portable
// ceiling: a longer `<dataDir>/ctm-instance.sock` cannot be bound on macOS, so a long data dir falls
// back to a short hashed path under os.tmpdir() — same data dir, same path, on every process.
const MAX_SOCKET_PATH_BYTES = 104;

// The fallback filename prefix (the boot log line and the tests name the same thing).
const FALLBACK_PREFIX = 'ctm-instance-';

/**
 * The socket path for a data dir: `<dataDir>/ctm-instance.sock`, or — when that exceeds
 * `sun_path`'s ceiling — a short, deterministic `ctm-instance-<sha1(dataDir)[:width]>.sock` under
 * `os.tmpdir()`. Deterministic so every process for one data dir computes the SAME path (the whole
 * lock depends on it). The fallback is documented in the report: it trades "inside the data dir" for
 * "short enough to bind" on the deepest macOS homes, which is the only way a Unix socket works there.
 *
 * The fallback must ALSO fit the ceiling — a `TMPDIR` that is itself long would otherwise hand
 * `listen()` an over-long path and fail with a bare EINVAL, so the digest is shortened until the
 * path fits (64 bits at the primary width; a shorter digest only narrows collision resistance for the
 * pathological long-TMPDIR case). A ceiling that cannot be met even at the minimum width is a loud,
 * named error rather than a deep `listen` failure.
 */
function instanceLockPath(dataDir, { tmpdir = nodeOs.tmpdir() } = {}) {
  const resolved = nodePath.resolve(String(dataDir));
  const preferred = nodePath.join(resolved, INSTANCE_LOCK_NAME);
  if (Buffer.byteLength(preferred) <= MAX_SOCKET_PATH_BYTES) return preferred;
  const digest = nodeCrypto.createHash('sha1').update(resolved).digest('hex');
  for (let width = 16; width >= 4; width -= 4) {
    const candidate = nodePath.join(tmpdir, `${FALLBACK_PREFIX}${digest.slice(0, width)}.sock`);
    if (Buffer.byteLength(candidate) <= MAX_SOCKET_PATH_BYTES) return candidate;
  }
  throw new Error(`instance lock: no Unix-socket path fits ${MAX_SOCKET_PATH_BYTES} bytes under ${tmpdir} (set a shorter TMPDIR)`);
}

/** The holder payload: one bounded line, no secret. `startedAt` is an ISO timestamp. */
function defaultHolder({ build = '' } = {}) {
  return { pid: process.pid, build: String(build || '').slice(0, 64), startedAt: new Date().toISOString() };
}

// --- the synchronous holder sidecar ------------------------------------------------------------
// A holder writes `<socketPath>.owner` the instant its bind succeeds. init/04.js reads it SYNCHRONOUSLY
// through `syncInstanceLockedHolder` BEFORE `S.dbModule.initDb()`, which is the one thing the async
// socket bind cannot do: the bind's refusal settles a microtask after the synchronous require chain
// has already reached the database open, so a second CTM on a LIVE holder's data dir used to run the
// whole boot-migration suite (main-write migrations, DDL and a host-identity mint) before it
// was refused.
//
// The sidecar is a CACHE, never the authority: the socket bind stays the lock, and every doubt (a
// missing or corrupt file, a dead or reused pid, a replaced socket) resolves to "not locked", so a
// stale sidecar can never wedge a boot — the async arm then decides exactly as it did before.
const INSTANCE_LOCK_OWNER_SUFFIX = '.owner';

/** The holder sidecar path for a socket path — always `<socketPath>.owner`, on either path branch. */
function instanceLockOwnerPath(lockPath) {
  return `${lockPath}${INSTANCE_LOCK_OWNER_SUFFIX}`;
}

// --- the module's whole SYNCHRONOUS surface -----------------------------------------------------
// `bin/main-thread-lint.js` counts every `fs.*Sync(` site. The instance lock needs ONE synchronous decision, and it
// must happen in server/init/04.js BEFORE `S.dbModule.initDb()`, so the whole sync surface is these
// TWO helpers — both boot-only, pre-event-loop, and caught on failure:
//   * `statLockSync`       — the bound socket's identity (dev/ino/isSocket), used by BOTH the sidecar
//                            WRITER (to stamp the identity it will later be checked against) and the
//                            boot CHECKER (to prove the socket on disk is still the recorded one);
//   * `readOwnerRecordSync` — the holder sidecar's record text, the checker's decision input.
// The writer PUBLISHES with `fs.promises.writeFile` (awaited before `acquireInstanceLock` resolves),
// so no synchronous write is needed and the module's sync surface stays at two call sites.

/** The bound socket's identity; the ONE synchronous fs read shared by the writer and the checker. */
function statLockSync(lockPath, { fs = nodeFs } = {}) {
  return fs.statSync(lockPath);
}

/** The holder sidecar's record text; the checker's decision input. */
function readOwnerRecordSync(ownerPath, { fs = nodeFs } = {}) {
  return fs.readFileSync(ownerPath, 'utf8');
}

/**
 * Publish the holder sidecar for a just-bound socket. Best-effort: a sidecar that cannot be written
 * costs only the synchronous pre-check (the boot falls back to the async arm), never the lock.
 *
 * The record carries the pid AND its start token (so a REUSED pid is not mistaken for the holder),
 * the boot id (Linux tick counts restart at boot, so the same token can recur in a later boot), and
 * the bound socket's `dev`/`ino` (so a socket left by an EARLIER holder can never vouch for this one).
 */
async function writeHolderSidecar({
  path: lockPath, holder, fs = nodeFs,
  readStartTokenSync = procInfo.readProcessStartTimeSync, readBootIdSync = procInfo.readBootIdSync,
} = {}) {
  try {
    const stat = statLockSync(lockPath, { fs });
    const record = {
      version: 1,
      pid: process.pid,
      pidStartToken: readStartTokenSync(process.pid),
      bootId: readBootIdSync(),
      socket: { dev: stat.dev, ino: stat.ino, isSocket: stat.isSocket() },
      build: holder && holder.build ? String(holder.build).slice(0, 64) : '',
      startedAt: holder && holder.startedAt ? String(holder.startedAt) : new Date().toISOString(),
    };
    await fs.promises.writeFile(instanceLockOwnerPath(lockPath), `${JSON.stringify(record)}\n`, { mode: OWNER_FILE_MODE });
    return true;
  } catch {
    return false; /* expected: a read-only data dir (or a vanished socket) only costs the pre-check */
  }
}

/**
 * The SYNCHRONOUS single-instance pre-check behind init/04.js.
 *
 * → `{ locked: true, path, holderPid }`  — a LIVE holder's own sidecar vouches for it
 * → `{ locked: false, reason, path? }`   — every other outcome; the boot proceeds to the async arm
 *
 * `locked` needs ALL of: a parseable record with a positive pid; that pid still ALIVE; its CURRENT
 * start token equal to the recorded one (a reused pid fails here); the same boot id (a record from an
 * earlier boot fails here); and the socket file still the very one recorded (same `dev`+`ino`, still
 * a socket). Anything unreadable is "not locked" — the async socket arm is the authority, this is
 * only the fast path that lets the boot refuse BEFORE it opens the database.
 */
function syncInstanceLockedHolder(dataDir, {
  fs = nodeFs,
  tmpdir,
  readStartTokenSync = procInfo.readProcessStartTimeSync,
  readBootIdSync = procInfo.readBootIdSync,
  kill = process.kill,
} = {}) {
  if (!dataDir) return { locked: false, reason: 'no_data_dir' };
  let lockPath;
  try {
    lockPath = instanceLockPath(dataDir, tmpdir === undefined ? {} : { tmpdir });
  } catch {
    return { locked: false, reason: 'no_path' }; /* expected: an unbindable data dir has no holder */
  }
  let record;
  try {
    record = JSON.parse(readOwnerRecordSync(instanceLockOwnerPath(lockPath), { fs }));
  } catch (error) {
    // ENOENT is the ordinary "no holder ever wrote a sidecar" (and the very first boot): not a fault.
    return { locked: false, reason: error && error.code === 'ENOENT' ? 'no_sidecar' : 'unreadable_sidecar', path: lockPath };
  }
  const pid = record && Number(record.pid);
  if (!Number.isSafeInteger(pid) || pid <= 0) return { locked: false, reason: 'bad_record', path: lockPath };
  try {
    kill(pid, 0);
  } catch (error) {
    // ESRCH (gone) is the ordinary stale case; EPERM means the pid EXISTS but belongs to another user —
    // alive, so it falls through to the token check rather than being called dead.
    if (!error || error.code !== 'EPERM') return { locked: false, reason: 'holder_exit', path: lockPath };
  }
  const token = readStartTokenSync(pid);
  if (typeof token !== 'string' || token.length === 0 || token !== record.pidStartToken) {
    return { locked: false, reason: 'pid_reused', path: lockPath };
  }
  const bootId = readBootIdSync();
  if (record.bootId && bootId && record.bootId !== bootId) return { locked: false, reason: 'stale_boot', path: lockPath };
  let socketStat;
  try {
    socketStat = statLockSync(lockPath, { fs });
  } catch {
    return { locked: false, reason: 'no_socket', path: lockPath }; /* expected: the holder's socket is gone */
  }
  const recorded = record.socket && typeof record.socket === 'object' ? record.socket : null;
  if (!socketStat.isSocket()) return { locked: false, reason: 'not_socket', path: lockPath };
  if (recorded && (recorded.dev !== socketStat.dev || recorded.ino !== socketStat.ino)) {
    return { locked: false, reason: 'socket_replaced', path: lockPath };
  }
  return { locked: true, path: lockPath, holderPid: pid };
}

/**
 * Bind the socket once. Resolves `{ ok: true, server }` on success; resolves
 * `{ ok: false, code: 'EADDRINUSE' }` for a taken path; rejects for any other listen error.
 */
function tryListen({ net, fs, path, holder }) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      // One line, then close. A client that never reads must not keep the holder's fd open.
      try { socket.on('error', () => {}); } catch { /* expected: registering an error listener on a fresh connection never throws */ }
      try { socket.end(`${JSON.stringify(holder)}\n`); } catch { /* expected: the peer may vanish between connect and write; the holder stays up */ }
    });
    let settled = false;
    const onError = (err) => {
      if (settled) return;
      settled = true;
      server.removeListener('listening', onListening);
      if (err && err.code === 'EADDRINUSE') { resolve({ ok: false, code: 'EADDRINUSE' }); return; }
      reject(err);
    };
    const onListening = () => {
      if (settled) return;
      settled = true;
      server.removeListener('error', onError);
      // The socket file is an implementation detail of a private lock: never world-readable.
      try { chmodPortable(path, OWNER_FILE_MODE, { fs }); } catch { /* expected: mode hardening is best-effort; the bind already succeeded */ }
      resolve({ ok: true, server });
    };
    server.once('error', onError);
    server.once('listening', onListening);
    try {
      server.listen(path);
    } catch (err) {
      onError(err);
    }
  });
}

/**
 * Probe `path` for a live holder. Returns one of three shapes:
 *   `{ live: true, holderPid?, holder? }`              — something answered; never reclaim
 *   `{ live: false, stale: true, code }`               — PROVED nothing holds the path as a socket
 *   `{ live: false, reason|error, code? }`             — undecided (timeout / other error); never reclaim
 *
 * `stale: true` means the connect REFUTED a live holder: ECONNREFUSED (a real Unix-socket file with
 * nothing bound — what a SIGKILLed holder leaves behind) or ENOENT (the path vanished) or ENOTSOCK
 * (the path exists but is not a socket at all — a live session-lock holder's path is always a socket,
 * so this too proves no holder; refusing it would wedge boot on a stray file). The tri-state is
 * load-bearing: every OTHER outcome (a slow-to-answer holder, EACCES, EPERM, …) is undecided and must
 * never be reclaimed, or a second CTM would unlink a LIVE holder's socket and silently bind over it —
 * exactly what the lock exists to stop. (Verified on macOS: SIGKILLed holder → ECONNREFUSED; a plain
 * file at the path → ENOTSOCK.)
 */
function probeHolder({ net, path, timeoutMs = 1500 } = {}) {
  return new Promise((resolve) => {
    const socket = net.connect(path);
    let buffer = '';
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      try { clearTimeout(timer); } catch { /* expected: a timer that already fired needs no clear */ }
      try { socket.destroy(); } catch { /* expected: the probe socket is already destroyed on this path */ }
      resolve(result);
    };
    const parse = () => {
      const line = buffer.split('\n')[0];
      if (!line) return null;
      try {
        const parsed = JSON.parse(line);
        const pid = Number(parsed && parsed.pid);
        return { live: true, holderPid: Number.isSafeInteger(pid) && pid > 0 ? pid : undefined, holder: parsed };
      } catch {
        // A live socket that answered garbage is still a live holder: never reclaim it.
        return { live: true, holderPid: undefined };
      }
    };
    const timer = setTimeout(() => finish({ live: false, reason: 'timeout' }), timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.includes('\n')) { const parsed = parse(); if (parsed) finish(parsed); }
    });
    socket.on('end', () => { const parsed = buffer ? parse() : null; finish(parsed || { live: false, reason: 'empty' }); });
    socket.on('close', () => { if (!done && buffer) { const parsed = parse(); if (parsed) finish(parsed); } });
    socket.on('error', (err) => {
      const code = err && err.code;
      // Proved-refused: a socket path with no listener (ECONNREFUSED), a path that vanished (ENOENT),
      // or a path that is not a socket at all (ENOTSOCK). None can be a live holder.
      if (code === 'ECONNREFUSED' || code === 'ENOENT' || code === 'ENOTSOCK') {
        finish({ live: false, stale: true, code });
        return;
      }
      finish({ live: false, error: err, code: String(code || 'unknown') });
    });
  });
}

/** Close the holder server, drop the sidecar and unlink the socket file. Idempotent; never rejects. */
async function releaseLock({ server, fs, path, sidecarFs = nodeFs }) {
  // The sidecar goes FIRST: once a release has begun this process is no longer a holder, so no boot
  // — not even one racing a still-alive, mid-teardown holder — should be told otherwise. Best-effort:
  // a missing sidecar is already "not a holder".
  try {
    await sidecarFs.promises.unlink(instanceLockOwnerPath(path));
  } catch {
    /* expected: the sidecar may already be gone (a racing release, or it was never written) */
  }
  if (server) {
    await new Promise((resolve) => {
      try { server.close(() => resolve()); } catch { /* expected: a server that never bound has nothing to close */ resolve(); }
    });
  }
  try {
    await fs.promises.unlink(path);
  } catch {
    /* expected: the socket file may already be gone (a racing release, or the OS reclaimed it) */
  }
}

/**
 * Acquire the instance lock for `dataDir`.
 *
 * → `{ ok: true, path, release(): Promise<void> }`
 * → `{ ok: false, code: 'instance_locked', path, holderPid? }`  — a live holder owns it
 *
 * `net`/`fs` are injected so the module is testable without real ports or the real filesystem; the
 * defaults are the real ones.
 */
async function acquireInstanceLock({
  dataDir, net = nodeNet, fs = nodeFs, holder, tmpdir,
  sidecarFs = nodeFs, readStartTokenSync = procInfo.readProcessStartTimeSync, readBootIdSync = procInfo.readBootIdSync,
} = {}) {
  if (!dataDir) throw new Error('acquireInstanceLock requires a dataDir');
  const path = instanceLockPath(dataDir, tmpdir === undefined ? {} : { tmpdir });
  const payload = { ...defaultHolder(), ...(holder && typeof holder === 'object' ? holder : {}) };
  // Publish the synchronous sidecar the moment the bind succeeds (see syncInstanceLockedHolder). It is
  // awaited, before `ok` is returned, so a boot starting right behind this one sees it.
  const publishSidecar = async () => writeHolderSidecar({ path, holder: payload, fs: sidecarFs, readStartTokenSync, readBootIdSync });
  try {
    await fs.promises.mkdir(nodePath.dirname(path), { recursive: true });
  } catch {
    /* expected: a data dir that cannot be created surfaces on the bind below */
  }

  const first = await tryListen({ net, fs, path, holder: payload });
  if (first.ok) {
    await publishSidecar();
    return { ok: true, path, release: () => releaseLock({ server: first.server, fs, path, sidecarFs }) };
  }

  // EADDRINUSE: is anyone home? A LIVE holder — or an UNDECIDED probe (timeout, EACCES, any other
  // error) — means locked. Only a PROVED-refused connect (ECONNREFUSED/ENOENT) may reclaim: an
  // undecided probe must never unlink a lock, or a slow-to-answer holder would be silently replaced.
  const probe = await probeHolder({ net, path });
  if (probe.live || !probe.stale) {
    return { ok: false, code: 'instance_locked', path, holderPid: probe.holderPid };
  }

  // Proved stale (ECONNREFUSED/ENOENT): the file is left over from a killed holder. Unlink and retry ONCE.
  try {
    await fs.promises.unlink(path);
  } catch {
    /* expected: a racing reclaimer may have already removed the stale socket file */
  }
  const second = await tryListen({ net, fs, path, holder: payload });
  if (second.ok) {
    await publishSidecar();
    return { ok: true, path, release: () => releaseLock({ server: second.server, fs, path, sidecarFs }) };
  }

  // Lost the race to a third process between unlink and rebind: report the live holder if we can.
  const again = await probeHolder({ net, path });
  return { ok: false, code: 'instance_locked', path, holderPid: again.holderPid };
}

/** The one boot log line for a lost race. */
function formatInstanceLockedLine(result) {
  const pid = result && Number.isSafeInteger(result.holderPid) ? result.holderPid : 'unknown';
  return `[instance-lock] another CTM holds ${result && result.path ? result.path : '<unknown>'} (pid ${pid})`;
}

/**
 * The exit policy in ONE place: log the holder line, then exit `INSTANCE_LOCK_EXIT`. `log`/`exit`
 * are injected so a test can observe both without ending the test runner.
 */
function exitOnInstanceLocked(result, { log = console, exit = (code) => process.exit(code) } = {}) {
  try { (log.error || log.log || (() => {})).call(log, formatInstanceLockedLine(result)); } catch { /* expected: a logging failure must not prevent the EX_TEMPFAIL exit */ }
  exit(INSTANCE_LOCK_EXIT);
}

// --- process-wide arm-once state ---------------------------------------------------------------
// The boot arms the lock ONCE (server/init/04.js, immediately before `S.dbModule.initDb()`) and the
// listener coordinator awaits the SAME promise before it binds the primary port. Memoized so the two
// call sites cannot race and open two sockets for one dataDir.
let _armed = null;
// The resolved acquisition when it SUCCEEDED, so a planned teardown can release it FIRST (see
// releaseInstanceLock). Null while nothing is held.
let _held = null;

/**
 * Arm (once per process) the instance lock for `dataDir`. Returns the memoized promise. The caller
 * passes `enabled: false` to skip entirely (flag off) and leave `armedInstanceLock()` null, which
 * restores the earlier synchronous bind path.
 */
function armInstanceLock({ enabled = true, ...options } = {}) {
  if (!enabled) return null;
  if (!_armed) {
    _armed = acquireInstanceLock(options).then((result) => {
      if (result && result.ok) _held = result;
      return result;
    });
  }
  return _armed;
}

/** The armed promise, or null when nothing armed the lock (flag off / non-boot caller). */
function armedInstanceLock() {
  return _armed;
}

/**
 * Release the lock THIS process holds — sidecar first, then the bound socket — and forget it. The
 * planned-restart teardown (server/parts/12-golive-preflight.js#_exitForLaunchdRestart) calls this at
 * the very TOP, before anything slow: a supervisor that respawns while this process is still tearing
 * down must find NO holder record here, or the new CTM would read a still-live pid and exit 75 — a
 * boot flap on every planned restart. Idempotent; resolves false when nothing was held.
 */
async function releaseInstanceLock() {
  const held = _held;
  _held = null;
  if (!held) return false;
  await held.release();
  return true;
}

/** Test-only: forget the memoized arm so a unit test can arm again. */
function _resetArmedInstanceLock() {
  _armed = null;
  _held = null;
}

module.exports = {
  INSTANCE_LOCK_EXIT,
  INSTANCE_LOCK_NAME,
  INSTANCE_LOCK_OWNER_SUFFIX,
  MAX_SOCKET_PATH_BYTES,
  instanceLockPath,
  instanceLockOwnerPath,
  syncInstanceLockedHolder,
  acquireInstanceLock,
  releaseInstanceLock,
  formatInstanceLockedLine,
  exitOnInstanceLocked,
  armInstanceLock,
  armedInstanceLock,
  _resetArmedInstanceLock,
};
