'use strict';

// PEER-PROCESS ATTRIBUTION for an Origin-less loopback WebSocket.
//
// The incident: a shell script drove CTM's WebSocket directly, and CTM could not say which
// session had done it. The answer is the process tree, not a token and not CTM_SESSION_ID (which is
// "never trusted", lib/lane-probe/tokens.js): the client end of a loopback TCP connection belongs to
// exactly one pid, and that pid's ppid chain reaches the pty of the session that ran the script. This
// module is that measurement, and nothing else:
//
//   resolveLoopbackPeerPid(socket)   the CLIENT's pid, from the kernel's own socket table
//   nearestSessionAncestor(pid, map) the first pid in that chain that is a live session's pid
//   attributeWs(ws, req, deps)       the cached per-socket answer, gated on the caller's door
//   recordLinkForSocket(...)         the one call a WS create/input site needs
//
// BEST EFFORT, ALWAYS: every failure — an unreadable /proc, a hidden pid, a missing lsof,
// a non-descendant caller — is `{pid: null, method: 'none'}`, never a throw and never a refusal. A
// caller we cannot name is recorded as `caller=''`, `attribution='none'` and the frame is delivered
// unchanged.
//
// WHY THE darwin PROBES GO THROUGH packages/shared/platform/proc-info.js (platform seam): a raw `lsof`/`ps`
// launch is a counted pattern-9 site (tools/platform-seam-lint.js), and a native `childProcess.execFile`
// in CTM is a counted process-launch site (bin/main-thread-lint.js). The packages/shared/platform seam owns both
// (the seam column), so this module reaches the two darwin probes
// through proc-info.js#tcpPeerPid / proc-info.js#processParentPidDarwin and keeps its injectable `launch`
// seam for tests. Linux reads procfs and launches nothing.
//
// WHY EVERY FILESYSTEM CALL IS ASYNC (fs.promises): this runs on the server's main thread, on the path
// a caller's very first frame takes. bin/main-thread-lint.js flags the synchronous fs surface, and a
// blocking readdir over ~1000 /proc/<pid>/fd trees would be a typed-latency bug, not just a lint
// failure.

const fsp = require('node:fs/promises');

// The platform seam (see the header). Its `run` seam is a promise-shaped execFile; this module keeps
// its own callback-shaped `launch` seam and adapts it (runFromLaunch) so tests can still inject a
// fake launcher and drive the darwin branch exactly as production does.
const { tcpPeerPid, processParentPidDarwin } = require('@memda/shared/platform/proc-info.js');

const PROC_ROOT = '/proc';
// The two procfs socket tables, exactly as procfs spells them. tcp6 is scanned when tcp yields no
// inode: a 127.0.0.1 connection is normally in tcp, but a dual-stack listener's client can appear in
// either (the v4-mapped form `::ffff:127.0.0.1`).
const TCP_TABLES = Object.freeze([`${PROC_ROOT}/net/tcp`, `${PROC_ROOT}/net/tcp6`]);
// /proc/net/tcp `st` column, hex, as the kernel prints it (include/net/tcp_states.h; the userspace
// mirror /usr/include/netinet/tcp.h spells the same enum `TCP_ESTABLISHED = 1`).
const TCP_STATE_ESTABLISHED = '01';
// /proc/net/tcp{6} column order: `sl local_address rem_address st tx_queue:rx_queue tr:tm->when
// retrnsmt uid timeout inode`. The socket's inode is the one number a pid's fd table spells as
// `socket:[<inode>]`, which is what makes the two halves join.
const TCP_INODE_COLUMN = 9;
// Its own bound: the ppid walk stops here. Deeper than any real agent/session nesting and shallow
// enough that a pid-recycling loop can never spin.
const MAX_ANCESTOR_STEPS = 32;
// /proc/<pid>/fd directories, scanned 64 pids at a time: the whole sweep is a few thousand readlinks,
// so it is chunked rather than serialised (a serial await per fd is the 100 ms+ version of this) and
// rather than fully parallel (that opens one fd per process on the box at once).
const FD_SCAN_CONCURRENCY = 64;
const DEFAULT_TIMEOUT_MS = 2000;

// The db module the routed ledger writer needs is an INJECTED seam, never a `require('./db')` (the
// lib/api/lane-probe.js precedent). tools/test-impact-graph.js counts EVERY static `require()` call site
// in a file — nested or not — and the fallback require here was the hub edge that pushed
// test-reach-lint's `hubFilesOver25Pct` over its ceiling. The WS wiring that holds db — server/init/08.js
// — calls `setDbModule(S.dbModule)` at boot; a missing seam makes the writer THROW (reported and
// swallowed by recordLinkForSocket), never fall back to a require.
let _dbModule = null;

/** Inject the db module the routed ledger writer needs (the boot wiring's one call). */
function setDbModule(dbModule) {
  _dbModule = dbModule || null;
}

// ------------------------------------------------------------------------------------------------
// Small, total helpers.
// ------------------------------------------------------------------------------------------------

/** The `origin` header of a request snapshot, trimmed, or '' — the browser/CLI discriminator. */
function originOf(req) {
  const headers = req && req.headers;
  const origin = headers ? headers.origin : null;
  return typeof origin === 'string' ? origin.trim() : '';
}

/** One attribution answer in the fixed shape: `{callerSessionId, method, ms}`. */
function answer(callerSessionId, method, startedAt) {
  return {
    callerSessionId: callerSessionId == null ? null : String(callerSessionId),
    method: callerSessionId ? method : 'none',
    ms: Math.max(0, Date.now() - startedAt),
  };
}

/** Reading one procfs/proc entry as text, or null when it cannot be read. Never throws. */
async function readTextOrNull(readFile, file) {
  try {
    return String(await readFile(file, 'utf8'));
  } catch {
    /* expected: an unreadable entry (a hidden pid, a process that exited mid-scan, a host without
       this procfs file) is "no answer for this pid", never an error for the caller */
    return null;
  }
}

/** readdir, or [] — a directory that vanished mid-scan is simply not part of the answer. */
async function readdirOrEmpty(readdir, dir) {
  try {
    return await readdir(dir);
  } catch {
    /* expected: /proc/<pid>/fd of a process that exited between the listing and this read */
    return [];
  }
}

/** readlink, or null — a racing fd disappears; a non-socket fd is not the one we are looking for. */
async function readlinkOrNull(readlink, file) {
  try {
    return String(await readlink(file));
  } catch {
    /* expected: the fd was closed between readdir and readlink */
    return null;
  }
}

/**
 * Adapt an execFile-shape launcher (callback last) to packages/shared/platform/proc-info.js's promise-shaped
 * `run` seam, so a test that injects `launch` drives the darwin probes exactly as production does.
 * Resolves `{ stdout, stderr }`; rejects on any launch failure — the caller degrades to
 * `method:'none'` ("if lsof fails, method:'none'").
 *
 * @param {Function} launch node `child_process.execFile`-shape launcher
 * @returns {(file: string, args: string[], options?: object) => Promise<{stdout: string, stderr: string}>}
 */
function runFromLaunch(launch) {
  return (file, args, options = {}) => new Promise((resolve, reject) => {
    launch(file, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

/** The proc-info `run` seam for a probe: an injected launcher adapted, else undefined (proc-info's own
 *  default `run`, a raw execFile, applies). */
function runFor(launch) {
  return typeof launch === 'function' ? runFromLaunch(launch) : undefined;
}

// ------------------------------------------------------------------------------------------------
// Linux: procfs read-side.
// ------------------------------------------------------------------------------------------------

/**
 * Is this /proc hex address a loopback one? Pure. Accepts 127.x.x.x (the address' LAST byte is 0x7F,
 * which is how the kernel prints 127.0.0.1 in /proc/net/tcp: `0100007F`) and the two IPv6 loopbacks —
 * `::1` (`…01000000`) and the v4-mapped `::ffff:127.0.0.1` (`…0100007F`).
 *
 * @param {string} addressHex the part of the local_address before its ':'
 * @returns {boolean}
 */
function isLoopbackHexAddress(addressHex) {
  const hex = String(addressHex || '').toUpperCase();
  if (!hex) return false;
  if (hex.length === 8) return hex.slice(6) === '7F'; // 127.0.0.1 (little-endian first byte last)
  if (hex.length === 32) {
    if (hex.endsWith('7F')) return true; // ::ffff:127.0.0.1
    return hex === '00000000000000000000000001000000'; // ::1
  }
  return false;
}

/**
 * The socket inodes whose LOCAL port is `portHex`, in the order they appear. Pure.
 *
 * The client's end of the connection is the row whose `local_address` port is the ephemeral port the
 * server sees as `socket.remotePort`; the server's own accepted socket has the server's listening port
 * as its local port, so it can never match.
 *
 * A local PORT alone is NOT unique on a loaded box: TCP identifies a connection by the whole 4-tuple, so
 * another process may legitimately hold `10.0.0.5:<port>` while our caller holds `127.0.0.1:<port>`
 * (the local-port-only form named an unrelated process). `remotePortHex`
 * is therefore the caller's own remote port (`socket.localPort`, the port it dialled), and when it is
 * known the row must match it too: two live sockets cannot share both ends.
 *
 * @param {string|null} text one /proc/net/tcp{6} table
 * @param {string} portHex the port, 4 uppercase hex digits
 * @param {{remotePortHex?: string, loopbackOnly?: boolean}} [options]
 * @returns {Array<{inode: string, state: string}>}
 */
function inodesForLocalPort(text, portHex, { remotePortHex = '', loopbackOnly = false } = {}) {
  if (typeof text !== 'string' || !portHex) return [];
  const found = [];
  for (const line of text.split('\n')) {
    const columns = line.trim().split(/\s+/);
    if (columns.length <= TCP_INODE_COLUMN) continue;
    const local = String(columns[1] || '');
    const colon = local.lastIndexOf(':');
    if (colon < 0 || local.slice(colon + 1).toUpperCase() !== portHex) continue;
    if (loopbackOnly && !isLoopbackHexAddress(local.slice(0, colon))) continue;
    if (remotePortHex) {
      const remote = String(columns[2] || '');
      const remoteColon = remote.lastIndexOf(':');
      if (remoteColon < 0 || remote.slice(remoteColon + 1).toUpperCase() !== remotePortHex) continue;
    }
    const inode = columns[TCP_INODE_COLUMN];
    // inode 0 is the kernel's "unowned" placeholder (TIME_WAIT rows): it names no process.
    if (!inode || inode === '0') continue;
    found.push({ inode, state: String(columns[3] || '') });
  }
  // ESTABLISHED first: the live client end is the connection we were just handed.
  found.sort((a, b) => Number(b.state === TCP_STATE_ESTABLISHED) - Number(a.state === TCP_STATE_ESTABLISHED));
  return found;
}

/** The pid holding `socket:[inode]`, or null. Walks /proc/<pid>/fd in chunks. */
async function pidForSocketInode(inode, { readdir = fsp.readdir, readlink = fsp.readlink } = {}) {
  const needle = `socket:[${inode}]`;
  const pids = (await readdirOrEmpty(readdir, PROC_ROOT)).filter((name) => /^\d+$/.test(name));
  for (let offset = 0; offset < pids.length; offset += FD_SCAN_CONCURRENCY) {
    const chunk = pids.slice(offset, offset + FD_SCAN_CONCURRENCY);
    const hits = await Promise.all(chunk.map(async (pid) => {
      const fds = await readdirOrEmpty(readdir, `${PROC_ROOT}/${pid}/fd`);
      for (const fd of fds) {
        if (await readlinkOrNull(readlink, `${PROC_ROOT}/${pid}/fd/${fd}`) === needle) return Number(pid);
      }
      return null;
    }));
    const hit = hits.find((pid) => pid !== null);
    if (hit !== undefined) return hit;
  }
  return null;
}

/**
 * The linux half of {@link resolveLoopbackPeerPid}: local port -> inode -> pid.
 *
 * `counterPort` is the port at the OTHER end of the caller's connection — the server's own listening
 * port (`socket.localPort`). Requiring both ends makes the match a whole 4-tuple (address family
 * aside), which is what actually identifies one connection (see {@link inodesForLocalPort}).
 */
async function linuxPidForPort(remotePort, counterPort, deps) {
  const portHex = remotePort.toString(16).toUpperCase().padStart(4, '0');
  const remotePortHex = Number.isInteger(counterPort) && counterPort > 0
    ? counterPort.toString(16).toUpperCase().padStart(4, '0')
    : '';
  for (const table of TCP_TABLES) {
    const text = await readTextOrNull(deps.readFile, table);
    for (const { inode } of inodesForLocalPort(text, portHex, { remotePortHex, loopbackOnly: true })) {
      const pid = await pidForSocketInode(inode, deps);
      if (pid) return pid;
    }
  }
  return null;
}

// ------------------------------------------------------------------------------------------------
// darwin: the socket table / process table, reached through packages/shared/platform/proc-info.js. This is OPEN:
// this path is written and unit-probed, and its answer is unmeasured on a Mac until it
// is run there.
// ------------------------------------------------------------------------------------------------

/** The darwin half: the client end of the loopback connection, via the platform seam. */
function darwinPidForPort(remotePort, deps) {
  return tcpPeerPid(remotePort, { run: runFor(deps.launch), excludePid: process.pid, timeoutMs: deps.timeoutMs });
}

// ------------------------------------------------------------------------------------------------
// The two exported measurements.
// ------------------------------------------------------------------------------------------------

/**
 * The pid at the CLIENT end of `socket`'s loopback connection, and how it was found.
 *
 * @param {{remotePort?: number, localPort?: number}} socket the accepted net.Socket (or WebSocket `_socket`)
 * @param {{platform?: string, timeoutMs?: number, readFile?: Function, launch?: Function}} [options]
 *        `launch` is an execFile-shape test seam; when omitted the darwin probes use the platform seam's
 *        own runner (packages/shared/platform/proc-info.js#defaultRun)
 * @returns {Promise<{pid: number|null, method: 'proc'|'socket-table'|'none', ms: number}>} never rejects
 */
async function resolveLoopbackPeerPid(socket, {
  platform = process.platform,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  readFile = fsp.readFile,
  launch = null,
} = {}) {
  const startedAt = Date.now();
  const remotePort = Number(socket && socket.remotePort);
  // No ephemeral client port means there is nothing to look up: a unix-socket or already-closed
  // connection is not attributed, never guessed at.
  if (!Number.isInteger(remotePort) || remotePort <= 0) return { pid: null, method: 'none', ms: 0 };
  // The caller's own local port is this socket's `localPort`; passing it disambiguates the lookup on a
  // busy box where another process happens to hold the same ephemeral port at another address.
  const counterPort = Number(socket && socket.localPort);
  const deps = { readFile, launch, timeoutMs };
  try {
    if (platform === 'linux') {
      const pid = await linuxPidForPort(remotePort, counterPort, deps);
      return { pid: pid || null, method: pid ? 'proc' : 'none', ms: Date.now() - startedAt };
    }
    if (platform === 'darwin') {
      const pid = await darwinPidForPort(remotePort, deps);
      return { pid: pid || null, method: pid ? 'socket-table' : 'none', ms: Date.now() - startedAt };
    }
    return { pid: null, method: 'none', ms: Date.now() - startedAt };
  } catch {
    /* expected: attribution is best effort — a failed probe is "no answer" (method 'none'),
       never an error the WS path has to handle */
    return { pid: null, method: 'none', ms: Date.now() - startedAt };
  }
}

/** The ppid of `pid`, or null when it cannot be read. */
async function parentPidOf(pid, platform, deps) {
  if (platform === 'linux') {
    const stat = await readTextOrNull(deps.readFile, `${PROC_ROOT}/${pid}/stat`);
    if (stat === null) return null;
    // `pid (comm) state ppid ...` — comm may itself contain ')', so the fields start after the LAST ')'
    // (man 5 proc: the comm field is what makes this file not space-separated).
    const close = stat.lastIndexOf(')');
    if (close < 0) return null;
    const fields = stat.slice(close + 1).trim().split(/\s+/);
    const ppid = Number(fields[1]);
    return Number.isInteger(ppid) ? ppid : null;
  }
  if (platform === 'darwin') {
    return processParentPidDarwin(pid, { run: runFor(deps.launch), timeoutMs: deps.timeoutMs });
  }
  return null;
}

/**
 * Walk `pid`'s parents (at most {@link MAX_ANCESTOR_STEPS} steps) and return the first pid that is a
 * live session's pid. Includes `pid` itself, so a client that IS a session (its own input) resolves.
 *
 * @param {number} pid
 * @param {Map<number, string>} sessionPidMap pid -> ctm session id
 * @param {{platform?: string, readFile?: Function, launch?: Function, timeoutMs?: number}} [options]
 * @returns {Promise<{pid: number, sessionId: string}|null>}
 */
async function nearestSessionAncestor(pid, sessionPidMap, {
  platform = process.platform,
  readFile = fsp.readFile,
  launch = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const byPid = sessionPidMap instanceof Map ? sessionPidMap : new Map();
  const deps = { readFile, launch, timeoutMs };
  let current = Number(pid);
  if (!Number.isInteger(current) || current <= 1) return null;
  for (let step = 0; step < MAX_ANCESTOR_STEPS; step += 1) {
    const sessionId = byPid.get(current);
    if (typeof sessionId === 'string' && sessionId) return { pid: current, sessionId };
    let parent = null;
    try {
      parent = await parentPidOf(current, platform, deps);
    } catch {
      /* expected: a probe failure ends the walk — the answer is "no session among the ancestors we
         could read", which the caller records as unattributed */
      parent = null;
    }
    if (!Number.isInteger(parent) || parent <= 1 || parent === current) return null;
    current = parent;
  }
  return null;
}

/**
 * Every pid that could stand for `session` in an ancestry walk. The FIRST is the session's own provider
 * pid — the pty leader its session host spawned, which is unique per session. The second is the host pid:
 * under the shared session-host POOL that is the SAME pid for every pooled session, which is exactly why
 * it is listed and then discarded as ambiguous below, and never allowed to name an arbitrary session.
 *
 * @param {object} session a `server-state.js#listSessions()` entry
 * @returns {number[]}
 */
function sessionPidsOf(session) {
  const pty = session && session.ptyProcess;
  const pids = [];
  const own = Number(pty && pty.pid) || Number(session && session.pid);
  if (Number.isInteger(own) && own > 1) pids.push(own);
  const host = Number(pty && pty.hostPid);
  if (Number.isInteger(host) && host > 1 && host !== own) pids.push(host);
  return pids;
}

/**
 * `pid -> ctm session id` for every live session on THIS process, through server-state.js's accessor
 * (never the raw session map — bin/session-access-lint.js).
 *
 * @returns {Map<number, string>}
 */
function defaultSessionPidMap() {
  const map = new Map();
  let live = [];
  try {
    live = require('../server-state').listSessions() || [];
  } catch {
    /* expected: a harness that stubs `require` (tests/prompt-submission-surfaces.test.js runs lib/ws/*
       in a sibling-only VM) cannot resolve server state, and then no session is attributed */
    return map;
  }
  // pid -> the set of sessions that claimed it. A pid claimed by exactly ONE session names that session;
  // a pid claimed by several is AMBIGUOUS and names nobody. The old `map.has(pid)` kept whichever session
  // happened to be listed first, which silently attributed a pooled connection to a stranger.
  const claims = new Map();
  for (const session of live) {
    if (!session) continue;
    const id = String(session.id || '');
    if (!id) continue;
    for (const pid of sessionPidsOf(session)) {
      if (!claims.has(pid)) claims.set(pid, new Set());
      claims.get(pid).add(id);
    }
  }
  for (const [pid, ids] of claims) {
    if (ids.size === 1) map.set(pid, ids.values().next().value);
  }
  return map;
}

// ------------------------------------------------------------------------------------------------
// The per-socket seam.
// ------------------------------------------------------------------------------------------------

/**
 * Is this connection one this module attributes? Exactly the two conditions: a LOOPBACK door, and an
 * upgrade that carried no `Origin` (a browser always sends one, so a browser socket is never probed —
 * which the caller observes as zero resolver calls).
 *
 * @param {object} ws
 * @param {object} req the upgrade request (or its snapshot) with `headers`
 * @returns {boolean}
 */
function isAttributableWs(ws, req) {
  const auth = ws && ws.auth;
  return !!(auth && auth.source === 'loopback' && !originOf(req));
}

/**
 * The socket the resolver is handed. The upgrade snapshot (`server/init/08.js`) keeps only
 * `remoteAddress`, so resolving from the snapshot ALONE can never name a caller: `resolveLoopbackPeerPid`
 * needs the client's ephemeral `remotePort`, which lives on the live `ws._socket`. Prefer the live socket
 * while it still exposes that port; fall back to the snapshot so an already-closed or synthetic socket
 * still yields the documented `{pid:null, method:'none'}` answer instead of a throw.
 *
 * @param {object} ws
 * @param {object|null} request the upgrade snapshot (`ws._ctmRequest`)
 * @returns {object|null}
 */
function peerSocketFor(ws, request) {
  const live = (ws && ws._socket) || null;
  const livePort = live ? Number(live.remotePort) : 0;
  if (Number.isInteger(livePort) && livePort > 0) return live;
  return (request && request.socket) || live || null;
}

/**
 * The cached attribution of a connection: resolve at most ONCE per socket, and hand every
 * later caller — including the 200-frame burst of the meta-test — the same answer.
 *
 * @param {object} ws
 * @param {object} req the upgrade request snapshot (`ws._ctmRequest`)
 * @param {{getSessionPidMap?: Function, resolvePid?: Function, ancestorOf?: Function}} [deps]
 * @returns {Promise<{callerSessionId: string|null, method: string, ms: number}>} never rejects
 */
async function attributeWs(ws, req, {
  getSessionPidMap = defaultSessionPidMap,
  resolvePid = resolveLoopbackPeerPid,
  ancestorOf = nearestSessionAncestor,
} = {}) {
  if (!ws || typeof ws !== 'object') return answer(null, 'none', Date.now());
  if (ws._callerAttribution) return ws._callerAttribution;
  // One resolution per socket even when frames race: the promise is installed synchronously, before
  // the first await inside, so a second frame in the same tick joins the first resolution.
  if (ws._callerAttributionPending) return ws._callerAttributionPending;
  const startedAt = Date.now();
  const request = req || ws._ctmRequest || null;
  const settle = (value) => {
    ws._callerAttribution = value;
    ws._callerAttributionPending = null;
    return value;
  };
  const resolve = async () => {
    const unaddressed = () => {
      // No door to attribute on, or no origin-less request: the negative answer is CACHED, so the
      // resolver is genuinely never called for this socket — not merely never called twice.
      ws._callerAttribution = answer(null, 'none', startedAt);
      ws._callerAttributionPending = null;
      return ws._callerAttribution;
    };
    if (!isAttributableWs(ws, request)) return unaddressed();
    let resolved = null;
    try {
      resolved = await resolvePid(peerSocketFor(ws, request));
    } catch {
      /* expected: the resolver is documented never to reject; a harness that replaces it may, and a
         failure to name the caller is an unattributed socket, not an error */
      resolved = { pid: null, method: 'none', ms: 0 };
    }
    if (!resolved || !resolved.pid) return { callerSessionId: null, method: 'none', ms: (resolved && resolved.ms) || Math.max(0, Date.now() - startedAt) };
    let map = new Map();
    try {
      map = (await getSessionPidMap()) || new Map();
    } catch {
      /* expected: an unreadable session map attributes nobody; the socket stays unattributed */
      map = new Map();
    }
    let ancestor = null;
    try {
      ancestor = await ancestorOf(resolved.pid, map);
    } catch {
      /* expected: as above — a failed walk is "no session among the ancestors" */
      ancestor = null;
    }
    const callerSessionId = ancestor && ancestor.sessionId ? String(ancestor.sessionId) : null;
    return answer(callerSessionId, resolved.method, startedAt);
  };
  const pending = resolve().then(settle, () => settle(answer(null, 'none', startedAt)));
  ws._callerAttributionPending = pending;
  return pending;
}

/**
 * The one call a WS create/input site needs: attribute this connection (cached) and write the ledger
 * row. Returns the written link, or null when the connection is not attributable, the caller IS the
 * target, or the write failed — in every case the frame's own behaviour is untouched (a link
 * is a recorded fact, never a gate).
 *
 * @param {object} args
 * @param {object} args.ws
 * @param {object} [args.req] the upgrade request snapshot; defaults to `ws._ctmRequest`
 * @param {string} args.targetSessionId
 * @param {'spawn'|'drive'} args.kind
 * @param {'ws_create'|'ws_input'} args.via
 * @param {Function} [args.record] the routed writer (lib/session-links.js#recordSessionLinkRouted)
 * @param {Function} [args.getSessionPidMap]
 * @param {Function} [args.resolvePid] test seam, forwarded to attributeWs
 * @param {Function} [args.ancestorOf] test seam, forwarded to attributeWs
 * @param {string} [args.machineId]
 * @returns {Promise<object|null>}
 */
async function recordLinkForSocket({
  ws, req = null, targetSessionId, kind, via,
  record = null, getSessionPidMap = defaultSessionPidMap, machineId = '',
  resolvePid = null, ancestorOf = null,
} = {}) {
  try {
    const request = req || (ws && ws._ctmRequest) || null;
    if (!ws || !isAttributableWs(ws, request)) return null;
    const target = String(targetSessionId || '');
    if (!target) return null;
    // `resolvePid`/`ancestorOf` are the same test seams attributeWs exposes, forwarded so a rig can
    // drive the WHOLE write path (the meta-test asserts "one resolution for 200 frames") without
    // reaching /proc. Production passes neither and gets the real resolver and walk.
    const attribution = await attributeWs(ws, request, {
      getSessionPidMap,
      ...(resolvePid ? { resolvePid } : {}),
      ...(ancestorOf ? { ancestorOf } : {}),
    });
    const caller = attribution && attribution.callerSessionId ? String(attribution.callerSessionId) : '';
    // The `drive` rule: a session driving ITSELF is not a link. A `spawn` target is
    // brand new, so the comparison can only pass for `input` — one rule, no branch on kind.
    if (caller && caller === target) return null;
    const write = record || defaultRecord;
    return await write({
      callerSessionId: caller,
      targetSessionId: target,
      kind,
      via,
      machineId: machineId || '',
      attribution: caller ? String(attribution.method || 'none') : 'none',
    });
  } catch (error) {
    // REPORT: the ledger is best effort — a link failure is visible and never touches the WS path.
    const detail = String((error && error.message) || error || 'session_link_record_failed').slice(0, 200);
    console.warn(`[peer-process] session link not recorded: ${detail}`);
    return null;
  }
}

/** The production writer: lib/session-links.js's owner-routed core write, handed the injected db
 * module (see `setDbModule`). Lazy so this module stays off the db require closure until a link is
 * actually written. */
function defaultRecord(link) {
  return require('./session-links').recordSessionLinkRouted(link, { dbModule: _dbModule });
}

/** This machine's minted id, or '' before boot has primed identity. */
function machineId() {
  try {
    const identity = require('./instance-identity-access').getInstanceIdentity({ required: false });
    return (identity && identity.instanceId) || '';
  } catch {
    /* expected: identity is not ready yet (early boot), and '' is the truthful answer */
    return '';
  }
}

module.exports = {
  resolveLoopbackPeerPid,
  nearestSessionAncestor,
  attributeWs,
  isAttributableWs,
  recordLinkForSocket,
  setDbModule,
  defaultSessionPidMap,
  machineId,
  originOf,
  inodesForLocalPort,
  MAX_ANCESTOR_STEPS,
  DEFAULT_TIMEOUT_MS,
};
