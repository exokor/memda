'use strict';

// Durable on-disk registry of session-host
// child processes (pooled + dedicated), so a later CTM process can discover and
// reconnect to a still-alive host after the primary CTM process restarts --
// the fork IPC channel cannot be re-established across a restart, but a
// unix-domain socket the host itself owns can be redialed.
//
// Pattern references: atomic write (lib/storage-migration.js), stale-pid
// liveness probe (lib/managed-browser-profile-migration.js).
// No new CTM_*/MEMDA_* env flags here -- dataDir is always caller-supplied.

const fs = require('fs');
const path = require('path');
const { execFile: _execFile } = require('./process-launch');
const os = require('os');
const crypto = require('crypto');
const net = require('net');
const {
  CONTROL_CONNECTION_ROLE,
  encodeFrame,
  createFrameDecoder,
  PROTOCOL_VERSION,
  FLOOR_VERSION,
} = require('./host-control-protocol');
const { pruneDeaths } = require('./host-crash-cap');
const { hostRuntimeCompatibilityDecision } = require('./host-runtime-compatibility');
const { hashClosureFiles } = require('./host-closure-hash');
const { forgetHostPgid } = require('./restart-survival');
const { createEndpoint, endpointFromRecord, connectEndpoint } = require('@memda/shared/platform/local-endpoint.js');
const { assertPrivate } = require('@memda/shared/platform/secure-fs.js');

const HOST_REGISTRY_DIRNAME = 'session-hosts';
// SOCKPATH: a unix-domain socket path is capped by sun_path -- 104 bytes on
// macOS, 108 on Linux (both minus 1 byte reserved for the NUL terminator the
// kernel appends). A deep CTM_DATA_DIR pushes `session-hosts/<id>.sock` past
// that cap; `listen()` then fails EINVAL, the host dies, and the session's
// process group is SIGTERM'd with no actionable client-visible error.
const SUN_PATH_LIMIT = process.platform === 'darwin' ? 104 : 108;
// Dedicated short-path root for the rare case where the registry-dir path is
// too long. Lives under os.tmpdir() (always short in practice -- ~49 bytes on
// macOS) rather than under dataDir, since dataDir's depth is exactly the
// thing that can blow the budget. Kept short and instance-agnostic: the
// fallback basename is a hash of the FULL intended path, which already
// encodes dataDir + sessionId/hostId + boot slug, so distinct instances don't
// collide.
const SOCKET_FALLBACK_DIRNAME = 'ctm-sock-fallback';
// A single small file recording UNEXPECTED host-process death
// timestamps, namespaced under the same per-instance registry dir as the host
// records themselves -- so a dev instance's crash history never bleeds into
// another instance's (or the primary's) decision.
const CRASH_LOG_FILENAME = 'crash-log.json';

function hostRegistryDir(dataDir) {
  return path.join(String(dataDir || ''), HOST_REGISTRY_DIRNAME);
}

// Security review: this dir holds unix sockets that control
// PTYs -- connecting to one means writing to the user's terminals -- so it
// must be reachable only by the owning user, tmux-socket-dir style.
// mkdir's `mode` is ignored for an already-existing directory, so a
// best-effort chmod follows for the case where the dir predates this change.
async function ensureHostRegistryDir(dataDir) {
  const dir = hostRegistryDir(dataDir);
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  try { await fs.promises.chmod(dir, 0o700); } catch { /* expected: best-effort on a pre-existing dir */ }
  return dir;
}

function socketFallbackRoot() {
  return path.join(os.tmpdir(), SOCKET_FALLBACK_DIRNAME);
}

// Same 0700-creation pattern as ensureHostRegistryDir (these dirs hold
// control sockets for PTYs, reachable only by the owning user), but
// synchronous -- both call sites in lib/session-host-manager.js compute the
// socket path synchronously, before fork(), the same way _openHostLogFd
// already mkdirSync's the registry dir for the host log file.
//
// This is reachable only from resolveHostSocketPath's 'unix' branch -- a win32 named
// pipe has no fallback directory to create and no mode to enforce, so it needs no equivalent here.
function ensureDirSync(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* expected: best-effort on a pre-existing dir */ }
  // Reviewer hardening: unlike the registry dir (which lives under the user's own dataDir), the
  // fallback root lives in a SHARED tmp dir, so another local user could pre-create it and the
  // best-effort chmod above would silently fail against a directory we do not own. That would
  // leave us binding a PTY control socket inside someone else's directory -- exactly the exposure
  // the 0700 rule exists to prevent. Verify ownership and mode instead of trusting the chmod,
  // and refuse loudly rather than proceeding: the caller treats a throw here the same as any
  // other host-setup failure, which is strictly safer than a silently shared socket dir.
  const st = fs.statSync(dir);
  if (typeof st.uid === 'number' && st.uid !== process.getuid?.()) {
    throw new Error(`[host-registry] refusing socket fallback dir not owned by this user: ${dir}`);
  }
  if ((st.mode & 0o077) !== 0) {
    throw new Error(`[host-registry] refusing group/world-accessible socket fallback dir: ${dir} (mode ${(st.mode & 0o777).toString(8)})`);
  }
  return dir;
}

// SOCKPATH: length-safe control-socket path resolver, shared by both
// session-host-manager.js call sites (dedicated + pool). `basename` is the
// filename this caller would have used today (e.g.
// `${sessionId}-${bootSlug}.sock`); the intended path is computed under the
// registry dir exactly as before.
//
// - Under the sun_path limit: returns that same path, unchanged. This is
//   provably a no-op for every normal install (see
//   tests/session-host-socket-path.test.js).
// - Over the limit: returns a short path under the dedicated fallback root
//   (created 0700), whose basename is a truncated sha256 of the INTENDED
//   path -- deterministic, so retries within a boot for the same input
//   resolve to the same socket.
//
// Returns `{ endpoint, path, fallback, reason }` so the caller can record the endpoint
// and log which one it got. `endpoint` is the platform seam's description -- `{ kind: 'unix', address }`
// on POSIX, `{ kind: 'pipe', address, id, secretHex }` on win32 -- and the length logic runs only for
// `kind: 'unix'`: a pipe name has no sun_path budget and no fallback root.
//
// `path` stays as the POSIX alias of `endpoint.address` for the callers that still bootstrap a host
// with it (lib/session-host-adapters.js, lib/host-handoff-orchestrator.js,
// lib/recovery-host-upgrade.js); it is '' for a pipe, because a pipe name is not a filesystem path and
// its secret must never travel in an environment variable. Never throws for the length
// computation itself; if fallback directory creation fails, that error propagates to the caller the
// same way a normal mkdir failure would (callers already handle fork/env setup failures as fatal for
// that host attempt).
function resolveHostSocketPath(dataDir, basename, { platform = process.platform } = {}) {
  const intended = path.join(hostRegistryDir(dataDir), String(basename || ''));
  const endpoint = createEndpoint({ socketPath: intended, platform });
  if (endpoint.kind !== 'unix') {
    return {
      endpoint,
      path: '',
      fallback: false,
      reason: 'win32 named pipe: no filesystem path and no sun_path limit; the endpoint travels in the fork IPC init frame',
    };
  }
  const limit = SUN_PATH_LIMIT - 1; // reserve 1 byte for the kernel's NUL terminator
  const intendedBytes = Buffer.byteLength(intended);
  if (intendedBytes <= limit) {
    return { endpoint, path: intended, fallback: false, reason: null };
  }
  const fallbackDir = ensureDirSync(socketFallbackRoot());
  const hash = crypto.createHash('sha256').update(intended).digest('hex').slice(0, 16);
  const fallbackPath = path.join(fallbackDir, `${hash}.sock`);
  const fallbackBytes = Buffer.byteLength(fallbackPath);
  const reason = `intended socket path (${intendedBytes} bytes) exceeds the sun_path limit ` +
    `(${SUN_PATH_LIMIT} bytes on ${platform}); using fallback root instead`;
  // Loud-failure requirement: if even the fallback path still blows the
  // budget (e.g. TMPDIR itself is abnormally deep), name the limit, the byte
  // length, and the path so the next person sees the cause, not a mystery
  // SIGTERM.
  if (fallbackBytes > limit) {
    // eslint-disable-next-line no-console
    console.error(
      `[host-registry] control socket path still exceeds sun_path limit ` +
      `(${SUN_PATH_LIMIT} bytes) after fallback: ${fallbackBytes} bytes: ${fallbackPath}`
    );
  }
  return { endpoint: createEndpoint({ socketPath: fallbackPath, platform }), path: fallbackPath, fallback: true, reason };
}

function recordFile(dataDir, hostId) {
  return path.join(hostRegistryDir(dataDir), `${safeComponent(hostId)}.json`);
}

// The path a host's
// own watchdog worker writes its stall file to -- read by the primary in a later
// release. Same registry dir as the host's own record so both live/die with the same
// per-instance dataDir.
// The one place this suffix is spelled, shared by hostStallFilePath() and
// by listHostRecords()'s skip so the two can never drift apart.
const STALL_FILE_SUFFIX = '-stall.json';

function hostStallFilePath(dataDir, hostId) {
  return path.join(hostRegistryDir(dataDir), `${safeComponent(hostId)}${STALL_FILE_SUFFIX}`);
}

function safeComponent(value) {
  return String(value || '').replace(/[^A-Za-z0-9._-]/g, '_');
}

// Atomic write: each publication owns an exclusive nonce-scoped tmp file in the same
// directory, then rename over the final path (same pattern as
// lib/storage-migration.js's atomicWriteJson). Caller is responsible for the
// directory already existing (ensureHostRegistryDir) -- this creates it too,
// defensively, since registry writes are fire-and-forget from the manager
// and must not throw into a PTY lifecycle path.
//
// The record now carries the endpoint it can be dialed on (readers rebuild it with
// endpointFromRecord, so a record written before this change -- no `endpoint` field -- still dials),
// and the record's privacy is asserted on the DIRECTORY rather than resting on the socket file's
// mode: a file mode is not a permission on NTFS, and on win32 the endpoint is a pipe with no file at
// all.
//
// The record must describe exactly ONE endpoint. A PIPE endpoint has no filesystem path, so a record
// that names one keeps it verbatim (a host publishes the same pipe name, secret included, that it
// listens on). A Unix endpoint's identity IS its `socketPath`, so it is (re)derived from `socketPath`
// rather than trusted verbatim: a caller that builds its record by spreading an older one and
// overriding only `socketPath` (the successor record in lib/recovery-host-upgrade.js) would otherwise
// persist the predecessor's stale endpoint, and every reader that dialed it would hang until its
// deadline.
async function writeHostRecord(dataDir, record, { platform = process.platform } = {}) {
  const dir = await ensureHostRegistryDir(dataDir);
  assertPrivate(dir);
  const hostId = String(record?.hostId || '');
  if (!hostId) throw new Error('writeHostRecord requires record.hostId');
  const finalPath = path.join(dir, `${safeComponent(hostId)}.json`);
  const tmpPath = `${finalPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const named = record?.endpoint;
  const endpoint = named && named.kind === 'pipe'
    ? named
    : (record?.socketPath ? createEndpoint({ socketPath: record.socketPath, platform }) : (named || null));
  const payload = { ...record, hostId, ...(endpoint ? { endpoint } : {}) };
  await fs.promises.writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  await fs.promises.rename(tmpPath, finalPath);
  return payload;
}

// Parses every `*.json` file in the registry dir. A file that fails to parse
// is unlinked (it can only be a torn write or leftover garbage -- writes are
// atomic via rename) and skipped rather than surfaced as an error.
async function listHostRecords(dataDir) {
  const dir = hostRegistryDir(dataDir);
  let entries;
  try {
    entries = await fs.promises.readdir(dir);
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
  const records = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    // The watchdog writes `<hostId>-stall.json` into
    // this same dir. It is NOT a host record and carries no `hostId`, so the
    // "no hostId => torn write, unlink it" cleanup below would DELETE a live
    // host's stall file -- exactly the evidence the readiness verdict reads.
    if (entry.endsWith(STALL_FILE_SUFFIX)) continue;
    const full = path.join(dir, entry);
    let raw;
    try {
      raw = await fs.promises.readFile(full, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') continue; // raced with a concurrent remove
      throw err;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      try { await fs.promises.unlink(full); } catch { /* expected: best-effort cleanup of an already-bad file */ }
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || !parsed.hostId) {
      try { await fs.promises.unlink(full); } catch { /* expected: best-effort cleanup of an already-bad file */ }
      continue;
    }
    records.push(parsed);
  }
  return records;
}

// A removed record must not leave its pid's
// cached process-group id behind -- a REUSED pid could otherwise read as a proven survivor. The record's
// pid is not a parameter of removeHostRecord, so read it off the record we are about to delete. Best
// effort: the unlink below is the real work, and an unreadable/corrupt record simply has nothing to forget.
async function _forgetRecordedPgid(dataDir, hostId) {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(recordFile(dataDir, hostId), 'utf8'));
    const pid = Number(parsed?.pid);
    if (Number.isInteger(pid) && pid > 0) forgetHostPgid(pid);
  } catch {
    /* expected: no record, no parsable pid, or no pid -- nothing to forget */
  }
}

async function removeHostRecord(dataDir, hostId) {
  await _forgetRecordedPgid(dataDir, hostId);
  const file = recordFile(dataDir, hostId);
  try {
    await fs.promises.unlink(file);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

// A registry record's `socketPath`
// is just as untrusted as its `pid` (see the security comment above) -- a
// corrupt/stale/tampered record must never make a caller unlink an arbitrary
// path. Mirrors `tools/ctm-dev-cleanup.js`'s `unlinkSocketIfWithinRegistry` (its
// own fix for the exact same field), confined to THIS dataDir's own
// `session-hosts/` dir rather than that script's `host.dir`-scoped shape.
//
// SOCKPATH: widened to ALSO accept a path inside the one designated fallback
// root (socketFallbackRoot()) -- resolveHostSocketPath() can legitimately
// hand out a socket there when the registry-dir path is too long for
// sun_path. This is still an explicit, narrow allowlist of exactly that one
// extra root, never "any path outside the registry dir": everything else
// (`/etc/passwd`, `/tmp/evil.sock`, a `../` traversal, etc.) is still refused.
//
// Never throws -- a refusal or an already-gone socket both just mean nothing
// was unlinked; the caller's own record-removal is unaffected either way.
function _isWithin(resolvedTarget, root) {
  const resolvedRoot = path.resolve(root) + path.sep;
  return `${resolvedTarget}${path.sep}` === resolvedRoot || resolvedTarget.startsWith(resolvedRoot);
}

async function unlinkSocketIfWithinRegistry(dataDir, socketPath) {
  const raw = String(socketPath || '');
  if (!raw) return false;
  const resolvedSocket = path.resolve(raw);
  const allowed = _isWithin(resolvedSocket, hostRegistryDir(dataDir)) ||
    _isWithin(resolvedSocket, socketFallbackRoot());
  if (!allowed) {
    return false;
  }
  try {
    await fs.promises.unlink(resolvedSocket);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

// A record is a CLAIM, not proof. The
// command line cannot prove ownership (every CTM instance on a box runs the same
// session-host-pool-process.js), and neither can serverBootId (our own previous boot's records
// also carry a foreign one) -- so ownership is the record's own data dir plus its socket's
// confinement, the same two facts `unlinkSocketIfWithinRegistry` already confines on.
//
//   - with dataDir present: realpath(record.dataDir) === realpath(dataDir) AND the socket is
//     inside hostRegistryDir(dataDir) or inside the one shared fallback root;
//   - without it (a legacy record): the socket resolves inside hostRegistryDir(dataDir) only.
//
// Never throws: an unreadable dir, an absent field, or a malformed record all mean "not proven".
function isOwnedHostRecord(record, dataDir) {
  try {
    const socketPath = String(record?.socketPath || '');
    if (!socketPath) return false;
    const resolvedSocket = path.resolve(socketPath);
    const claimedDataDir = String(record?.dataDir || '');
    if (!claimedDataDir) return _isWithin(resolvedSocket, hostRegistryDir(dataDir));
    if (fs.realpathSync(claimedDataDir) !== fs.realpathSync(String(dataDir || ''))) return false;
    return _isWithin(resolvedSocket, hostRegistryDir(dataDir)) || _isWithin(resolvedSocket, socketFallbackRoot());
  } catch {
    return false; // expected: an unresolvable path is never evidence of ownership
  }
}

// The live process's start time, the portable answer to PID reuse (Node has no
// pidfd). LC_ALL=C keeps `ps`'s own date format stable across locales, since the value is only
// ever compared to itself. Resolves '' for a dead pid, a missing `ps`, or a timeout -- callers
// treat "no reading" as "cannot prove identity", so this must never throw.
//
// There is no `ps` on Windows, so the identity question is "not applicable" -- resolve
// '' WITHOUT spawning anything. The caller's liveness answer is the endpoint instead: on win32 a
// dial that resolves ENDPOINT_GONE (or any connect failure) is dead, and a dial that answers is alive
// (see probeHostAliveDetailed). POSIX is unchanged.
async function readProcessStartTime(pid, { execFile = _execFile, timeoutMs = 2000, platform = process.platform } = {}) {
  if (platform === 'win32') return '';
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return '';
  return new Promise((resolve) => {
    try {
      execFile('ps', ['-o', 'lstart=', '-p', String(n)], { encoding: 'utf8', timeout: timeoutMs, env: { ...process.env, LC_ALL: 'C' } }, (err, stdout) => {
        resolve(err ? '' : String(stdout || '').trim());
      });
    } catch {
      resolve(''); // expected: execFile only throws synchronously on a bad argument
    }
  });
}

// The ONE refusal decision shared by every host-kill routine (`_shutdownOrphanHost`
// in server/parts/57-pid-command.js is the only one). Returns '' when the record is provably ours
// and, with `checkStart`, still names the pid incarnation the record was written for; otherwise the
// refusal reason, having logged it. Both refusals mean the caller must leave NOTHING on the wire --
// no control frame, no `process.kill` -- because a record we cannot prove is ours (a migrated/copied
// registry naming a sibling instance's live host) or one whose pid has since been reused is exactly
// the failure this guards against.
//
//   - `'foreign'`    -- `isOwnedHostRecord` says the record is not this data dir's.
//   - `'pid-reused'` -- owned, but the pid's live start time is not the recorded one. A legacy
//     record with no `pidStartedAt` keeps today's command-line-only behavior; an unreadable start
//     time counts as "not proven", never as "proven".
//
// It lives here, next to the two predicates it is built from, so a split part can call it on ONE
// line: `tools/logical-source.js` pins every top-level statement of a split part to its plan line span.
async function refuseUnprovenHostSignal(record, dataDir, { checkStart = false, platform = process.platform } = {}) {
  if (!isOwnedHostRecord(record, dataDir)) {
    console.log(`[host-registry] foreign host record ${record?.hostId} (pid=${record?.pid} dataDir=${record?.dataDir || '-'} socket=${record?.socketPath}) — not signalling`);
    return 'foreign';
  }
  if (checkStart) {
    // On win32 the read resolves '' ("identity not applicable") without spawning anything, so
    // the comparison below can never turn an unprovable identity into a refusal.
    const liveStartedAt = await readProcessStartTime(record.pid, { platform });
    if (record.pidStartedAt && liveStartedAt !== String(record.pidStartedAt)) {
      console.log(`[host-registry] host ${record.hostId} pid ${record.pid} was reused (start ${record.pidStartedAt} ≠ ${liveStartedAt}) — not signalling`);
      return 'pid-reused';
    }
  }
  return '';
}

// The ownership fields every record written through the manager's registry path
// carries. A record is a claim and these two fields are what make it provable later, so
// they are stamped HERE -- next to the dir, the fallback root and the predicate that reads them
// back (isOwnedHostRecord) -- rather than in the frozen lib/session-host-manager.js call site.
//
// `cache` is the caller's own (hostId, pid) -> promise memo: the pooled record is rewritten on
// every createPty, and one `ps` per rewrite would be pure waste. Resolves a NEW record object
// with `dataDir` (the realpath; the resolved path if realpath fails) and, when the pid's start
// time is actually readable, `pidStartedAt`. It never rejects: an unprovable start time is
// omitted, never written as if it proved identity.
function stampHostRecordOwnership(dataDir, record, cache = new Map(), { platform = process.platform } = {}) {
  let resolvedDataDir;
  try {
    resolvedDataDir = fs.realpathSync(String(dataDir || ''));
  } catch {
    resolvedDataDir = path.resolve(String(dataDir || '')); // expected: an absent data dir is the caller's own failure, not a write-blocker
  }
  const key = `${resolvedDataDir}\u0000${String(record?.hostId || '')}\u0000${Number(record?.pid) || 0}`;
  let pending = cache.get(key);
  if (!pending) {
    // Win32 resolves '' here without running `ps` (there is none); identity is then simply not
    // part of the record, and liveness comes from the endpoint instead.
    pending = readProcessStartTime(record?.pid, { platform }).catch(() => ''); // expected: an unreadable start time is not proof of identity
    cache.set(key, pending);
  }
  return pending.then((pidStartedAt) => ({ ...record, dataDir: resolvedDataDir, ...(pidStartedAt ? { pidStartedAt } : {}) }));
}

function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    // ESRCH: no such process -- dead. EPERM: process exists, owned by someone
    // else -- alive. Anything else: treat as dead, never throw (probes must
    // be honest-failure, never crash the caller).
    return err?.code === 'EPERM';
  }
}

// Dead-pid + live-socket-roundtrip liveness probe. Never throws -- any
// failure (dead pid, dial error, timeout, malformed reply) resolves false.
// `connect` is injectable so tests can point at an in-test net server
// without a real socket file, and `dialTimeoutMs` bounds the whole round
// trip so a wedged (but connectable) socket can't hang a caller forever.
//
// The record's endpoint (endpointFromRecord, so a record written before this change
// still dials) is what is probed. On win32 the pid check and the start-time read are gone -- "identity
// not applicable" -- and the endpoint IS the liveness answer: a pipe vanishes with its owner, so a
// connect that fails (ENDPOINT_GONE) is a dead host, and one that completes the mutual handshake and
// answers a state frame is alive. POSIX keeps today's dead-pid short-circuit.
async function probeHostAliveDetailed(record, {
  dialTimeoutMs = 500,
  connect = net.createConnection,
  connectEndpointFn = connectEndpoint,
  includeState = false, // Also return the host's `state` frame (a PROBE hello never resumes restored PTYs)
  platform = process.platform,
} = {}) {
  const endpoint = endpointFromRecord(record);
  if (!endpoint || !endpoint.address) return { alive: false, reason: 'no-socket-path' };
  if (platform === 'win32') return probeHostEndpointAlive(endpoint, { dialTimeoutMs, connectEndpointFn, includeState });
  if (!isProcessAlive(record.pid)) return { alive: false, reason: 'pid-dead' };
  return new Promise((resolve) => {
    let settled = false;
    let conn;
    const finish = (result, reason, extra) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { conn?.destroy(); } catch { /* expected: connection may already be gone */ }
      resolve({ alive: result === true, reason: reason || (result === true ? 'compatible' : 'dial-error'), ...extra });
    };
    // dialTimeoutMs 0 = no deadline: the probe ends only on connect/error/frame.
    const timer = Number(dialTimeoutMs) === 0 ? null : setTimeout(() => finish(false, 'dial-timeout'), Math.max(1, Number(dialTimeoutMs) || 500));
    if (timer && typeof timer.unref === 'function') timer.unref();
    try {
      conn = connect(endpoint.address);
    } catch {
      finish(false, 'dial-error');
      return;
    }
    const decoder = createFrameDecoder({
      onFrame: (msg) => {
        // Compatibility is the content hash of the host's loaded files + floor version.
        // A different hash is 'upgrade-pending' and still alive (adopt now, upgrade later).
        if (!msg || msg.type !== 'state') return finish(false, 'bad-state-reply');
        const diskClosureHash = hashClosureFiles(Array.isArray(msg.closureFiles) ? msg.closureFiles : []);
        const decision = hostRuntimeCompatibilityDecision({
          expectedProtocol: PROTOCOL_VERSION,
          actualProtocol: msg.protocolVersion,
          expectedFloor: FLOOR_VERSION,
          actualFloor: msg.floorVersion,
          diskClosureHash,
          hostClosureHash: msg.closureHash,
        });
        // upgrade-pending also reports which kind and both hashes (boot-reconcile logs them).
        finish(decision.compatible === true, decision.reason, decision.upgrade
          ? { upgrade: decision.upgrade, hostClosureHash: String(msg.closureHash || ''), diskClosureHash, ...(includeState ? { state: msg } : {}) } : (includeState ? { state: msg } : undefined));
      },
      onError: () => finish(false, 'bad-state-reply'),
    });
    conn.on('connect', () => {
      try {
        conn.write(probeHelloFrame());
      } catch {
        finish(false, 'dial-error');
      }
    });
    conn.on('data', (chunk) => decoder.push(chunk));
    conn.on('error', () => finish(false, 'dial-error'));
    conn.on('close', () => finish(false, 'dial-error'));
  });
}

function probeHelloFrame() {
  return encodeFrame({
    type: 'hello',
    serverBootId: 'probe',
    connectionRole: CONTROL_CONNECTION_ROLE.PROBE,
    lastSeq: 0,
    protocolVersion: PROTOCOL_VERSION,
    floorVersion: FLOOR_VERSION,
  });
}

// Win32 liveness. There is no pid identity to check and no `ps` to read, so the
// endpoint is the whole answer: the seam connects and completes the mutual handshake, and a name
// that is gone (the owner exited) rejects with ENDPOINT_GONE -- a dead host, reported the same way as
// any other failed dial. A completed handshake plus a `state` reply is alive.
async function probeHostEndpointAlive(endpoint, {
  dialTimeoutMs = 500,
  connectEndpointFn = connectEndpoint,
  includeState = false,
} = {}) {
  const deadlineMs = Number(dialTimeoutMs) === 0 ? undefined : Math.max(1, Number(dialTimeoutMs) || 500);
  let conn;
  try {
    conn = await connectEndpointFn(endpoint, { deadlineMs });
  } catch (error) {
    return { alive: false, reason: error?.code === 'ENDPOINT_GONE' ? 'endpoint-gone' : 'dial-error' };
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result, reason, extra) => {
      if (settled) return;
      settled = true;
      try { conn.destroy(); } catch { /* expected: the probe owns this connection and may already be gone */ }
      resolve({ alive: result === true, reason: reason || (result === true ? 'compatible' : 'dial-error'), ...extra });
    };
    const decoder = createFrameDecoder({
      onFrame: (msg) => {
        if (!msg || msg.type !== 'state') return finish(false, 'bad-state-reply');
        const diskClosureHash = hashClosureFiles(Array.isArray(msg.closureFiles) ? msg.closureFiles : []);
        const decision = hostRuntimeCompatibilityDecision({
          expectedProtocol: PROTOCOL_VERSION,
          actualProtocol: msg.protocolVersion,
          expectedFloor: FLOOR_VERSION,
          actualFloor: msg.floorVersion,
          diskClosureHash,
          hostClosureHash: msg.closureHash,
        });
        finish(decision.compatible === true, decision.reason, decision.upgrade
          ? { upgrade: decision.upgrade, hostClosureHash: String(msg.closureHash || ''), diskClosureHash, ...(includeState ? { state: msg } : {}) } : (includeState ? { state: msg } : undefined));
      },
      onError: () => finish(false, 'bad-state-reply'),
    });
    conn.on('data', (chunk) => decoder.push(chunk));
    conn.on('error', () => finish(false, 'dial-error'));
    conn.on('close', () => finish(false, 'dial-error'));
    try {
      conn.write(probeHelloFrame());
    } catch {
      finish(false, 'dial-error');
    }
  });
}

async function probeHostAlive(record, options = {}) {
  return (await probeHostAliveDetailed(record, options)).alive;
}

function crashLogFile(dataDir) {
  return path.join(hostRegistryDir(dataDir), CRASH_LOG_FILENAME);
}

// Reads the pruned death-timestamp list. Never throws: a missing file, torn
// write, or malformed shape all resolve to `[]` -- this feeds a safety
// decision (crash cap), not a correctness-critical read.
async function readHostCrashes(dataDir) {
  let raw;
  try {
    raw = await fs.promises.readFile(crashLogFile(dataDir), 'utf8');
  } catch {
    // Missing file (ENOENT, the common case) or any other read failure: this
    // feeds a crash-cap safety decision, not a correctness-critical read, so
    // every failure mode resolves to "no known deaths" rather than throwing.
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    const deaths = Array.isArray(parsed?.deaths) ? parsed.deaths : [];
    return deaths.filter((t) => Number.isFinite(Number(t))).map((t) => Number(t));
  } catch {
    return [];
  }
}

// Appends one death timestamp (default now) and prunes the file down to the
// crash-cap window on every write so it never grows unbounded across a long
// uptime. Atomic tmp+rename, same pattern as writeHostRecord.
async function recordHostCrash(dataDir, at = Date.now()) {
  const dir = await ensureHostRegistryDir(dataDir);
  const existing = await readHostCrashes(dataDir);
  const pruned = pruneDeaths(existing, at);
  pruned.push(Number(at) || Date.now());
  const finalPath = path.join(dir, CRASH_LOG_FILENAME);
  const tmpPath = `${finalPath}.${process.pid}.${Date.now()}.tmp`;
  await fs.promises.writeFile(tmpPath, `${JSON.stringify({ deaths: pruned }, null, 2)}\n`, { mode: 0o600 });
  await fs.promises.rename(tmpPath, finalPath);
  return pruned;
}

module.exports = {
  HOST_REGISTRY_DIRNAME,
  SUN_PATH_LIMIT,
  SOCKET_FALLBACK_DIRNAME,
  hostRegistryDir,
  hostStallFilePath,
  socketFallbackRoot,
  resolveHostSocketPath,
  ensureHostRegistryDir,
  writeHostRecord,
  listHostRecords,
  removeHostRecord,
  unlinkSocketIfWithinRegistry,
  isOwnedHostRecord,
  refuseUnprovenHostSignal,
  stampHostRecordOwnership,
  readProcessStartTime,
  probeHostAlive,
  probeHostAliveDetailed,
  isProcessAlive,
  crashLogFile,
  readHostCrashes,
  recordHostCrash,
};
