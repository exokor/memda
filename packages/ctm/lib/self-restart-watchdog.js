'use strict';

// The self-restart watchdog runtime
//
//
// WHY THIS EXISTS. A CTM process can be alive but serve nobody. At
// EMFILE libuv's accept path closes every inbound connection without calling the server's callback,
// so no in-process event fires — nothing to hang a handler on. The only detector is an ACTIVE probe
// run on a timer, and the only cure is the process replacing itself through the guarded
// in-process restart. This module is that timer and those probes; the decision table itself
// lives in lib/self-restart-policy.js, pure, and this file never makes a decision of its own.
//
// WHAT IT MAY NOT DO. No exit, no signal, no supervisor command, no HTTP to the restart route: the
// restart goes through the injected `restartCtmInProcess` and nothing else. Probes are
// injectable so a test drives the whole state machine with no listener, no socket and no clock —
// the production defaults (fd open/close, loopback GET /livez, LAN tls.connect per
// currentLanListeners() row, outbound rows' lastErrorCode) are supplied by the caller in deps and
// used only when it supplies nothing. Every timer and every promise here is bounded.

const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const tls = require('tls');
const crypto = require('crypto');
const { performance: perfHooksPerformance } = require('perf_hooks');
const { callbackify } = require('node:util');

const policy = require('./self-restart-policy');
const { createJudgingRuntime } = require('./self-restart-judging');
const { createFdEvidence } = require('./fd-evidence');
const { restartSupervisorOf } = require('./restart-guard');
const hubLinkLatch = require('./hub-link-latch');
// The journal this watchdog's receipts come from is OWNED by lib/lifecycle-journal.js, so its boot-time read goes back through
// that module too — a bounded 8 KiB tail read, never a whole-file one. The judging module appends the judge /
// demotion / promotion rows through the same module.
const { readLastLifecycleLine, appendLifecycleLine } = require('./lifecycle-journal');
// every probe dial is pinned DIRECT — a user's overseas proxy must
// never hairpin a loopback or LAN liveness probe. `directAgent` is the one primitive for it (the
// same one lib/peer-transport.js and lib/reach-dialer.js use on the peer lanes).
const { directAgent } = require('@memda/shared/network/egress-proxy');
// safety: the ONE atomic-write primitive, used synchronously on the restart path
// where the async writeState() loses the restart row to EMFILE.
const { writeFileAtomicSync, renameReplace } = require('@memda/shared/platform/fs-replace');

const { DEFAULTS } = policy;

const STATE_DIR = 'self-restart';
const STATE_FILE = 'state.json';
const JOURNAL_FILE = 'self-restart.jsonl';
// Safety: the restart write happens at EMFILE, where a fresh open() has no fd
// left to take — the async writeState() lost the restart row
// 1 ms before the restart, so the relaunched process would see budget.used = 0 and nothing
// to judge and would flap every MIN_INTERVAL_MS forever (the flapping case, with no not_fixed
// demotion). The watchdog therefore owns a small reserve, opened in start() and released immediately
// before the synchronous restart write. 4 × /dev/null is the smallest size that covers
// writeFileAtomicSync's real fd need — the tmp file, the directory-fsync handle (syncDirSync opens the
// dir), and 2 of margin for the rename/unlink path — with no fd held for longer than the write.
const RESTART_RESERVE_FDS = 4;
/** The pipeline takes at most capture → ask_peer → ask_lease → restart; the bound is slack. */
const MAX_STEPS_PER_TICK = 12;
const RECENT_RECEIPTS_MAX = 5;
const LIVEZ_PATH = '/livez';
const IDENTITY_PATH = '/api/machine-pairing/identity';
const SNAPSHOT_MAX_BYTES = 8 * 1024;

function errText(err) {
  if (err == null) return null;
  if (typeof err === 'string') return err;
  return err.code ? `${err.code}: ${err.message || String(err)}` : (err.message || String(err));
}

/**
 * Top up `reserve` to RESTART_RESERVE_FDS /dev/null fds (idempotent: an already-full reserve is left
 * alone; a machine already at its limit logs and carries on). Fills in place rather than returning a
 * fresh array, so a partial reserve is topped up later instead of being abandoned fd-and-all.
 */
function openRestartReserve(fsImpl, reserve, log) {
  while (reserve.length < RESTART_RESERVE_FDS) {
    try {
      reserve.push(fsImpl.openSync('/dev/null', 'r'));
    } catch (err) {
      log('self-restart.restart-reserve-failed', { level: 'warn', error: errText(err) });
      break; /* expected: a machine already at its limit cannot reserve; the sync write reports for itself */
    }
  }
  return reserve.length;
}

/** Release every held reserve fd. Idempotent; safe to call again from stop(). */
function releaseRestartReserve(fsImpl, reserve) {
  const count = reserve.length;
  while (reserve.length) {
    const fd = reserve.pop();
    try {
      fsImpl.closeSync(fd);
    } catch {
      /* expected: a reserve fd already closed is not an error, least of all at EMFILE */
    }
  }
  return count;
}

/** A process out of file descriptors: the async write cannot take one, but the reserve can free four. */
function isFdExhaustion(err) {
  const code = err && err.code;
  return code === 'EMFILE' || code === 'ENFILE';
}

/**
 * Atomic by construction: a full write to a sibling tmp, then one rename. The async twin of
 * writeStateFileSync() below — a full or read-only dataDir must not take the watchdog down with it.
 *
 * safety: if the async write fails ONLY because the process is out of fds
 * (EMFILE/ENFILE — the dev run wrote `[self-restart.state-write-failed] EMFILE` 37 times and lost the
 * incident, the demotion and the judgement), fall back to the restart path's own 4-fd reserve: release
 * it, take the SAME durable synchronous write the restart uses, then re-arm. NO await or yield between
 * the three, so nothing else can take the freed fds first. Any other error keeps today's behaviour.
 */
async function writeStateFile(fsImpl, statePath, state, log, reserve = null) {
  if (!statePath) return;
  const tmp = `${statePath}.tmp-${process.pid}`;
  try {
    await fsImpl.promises.mkdir(path.dirname(statePath), { recursive: true });
    await fsImpl.promises.writeFile(tmp, JSON.stringify(state, null, 2));
    // Through the platform seam (win32 retries a sharing-violation replace); the injected fs is
    // promise-style, so adapt it to the callback shape renameReplace calls.
    await renameReplace(tmp, statePath, { fs: { rename: callbackify(fsImpl.promises.rename.bind(fsImpl.promises)) } });
  } catch (err) {
    if (!isFdExhaustion(err) || !reserve) {
      log('self-restart.state-write-failed', { error: errText(err) });
      return; /* expected: a full or read-only dataDir must not take the watchdog down with it */
    }
    releaseRestartReserve(fsImpl, reserve);
    const ok = writeStateFileSync(fsImpl, statePath, state, log);
    openRestartReserve(fsImpl, reserve, log);
    // REPORT: the reserve write succeeded (the state survived EMFILE) or, if the disk is also full, the
    // synchronous twin has already logged `state-write-sync-failed` — we only name which path ran.
    if (ok) log('self-restart.state-write-reserve', { level: 'debug', error: errText(err) });
    else log('self-restart.state-write-failed', { level: 'warn', error: errText(err) });
  }
}

/**
 * The SYNCHRONOUS twin of writeState(), taken on the restart path. MUST be called with no `await` or
 * yield after releaseRestartReserve(): the freed fds have to still be there when the tmp open runs, and
 * anything that yields lets the dev fault seam's 50 ms top-up (or a real leak's own async work) take
 * them first. A failure is REPORTED and the restart still proceeds — the restart is the cure; a durable
 * write that cannot land must never cancel it.
 */
function writeStateFileSync(fsImpl, statePath, state, log) {
  if (!statePath) return true;
  try {
    fsImpl.mkdirSync(path.dirname(statePath), { recursive: true });
    writeFileAtomicSync(statePath, JSON.stringify(state, null, 2), { fs: fsImpl });
    return true;
  } catch (err) {
    log('self-restart.state-write-sync-failed', { level: 'warn', error: errText(err) });
    return false; /* REPORT: a failed durable write must not cancel the restart it is recording */
  }
}

/** which probe failure a socket error is. Only a local errno is ever decisive. */
function classifyNetFailure(err) {
  const code = (err && err.code) || null;
  if (code && policy.LOCAL_ERRNOS.includes(code)) return { failure: 'local_errno', code };
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ERR_SSL_WRONG_VERSION_NUMBER') {
    return { failure: 'reset', code };
  }
  if (code === 'ETIMEDOUT' || code === 'TIMEOUT') return { failure: 'timeout', code };
  return { failure: 'other', code };
}

function spkiOf(cert) {
  if (!cert || !cert.raw) return null;
  try {
    const x509 = new crypto.X509Certificate(cert.raw);
    return crypto.createHash('sha256').update(x509.publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
  } catch {
    return null; /* expected: a leaf the runtime cannot parse is "not verifiable", never a throw */
  }
}

/**
 * The scheduling document this runtime hands to the policy and times itself with.
 * `deps.policy` is the caller's dev/test compression, merged OVER DEFAULTS so a partial object can never
 * blank a gate, and only FINITE NUMBERS are believed — a garbage value (NaN, a string, null from an
 * unparsable env var) falls back to the shipped default instead of disabling a bound. With no deps.policy
 * the result is DEFAULTS itself, so every number is byte-identical to the earlier behaviour.
 */
function normalizePolicy(overrides) {
  if (!overrides || typeof overrides !== 'object') return DEFAULTS;
  const merged = { ...DEFAULTS };
  for (const [key, value] of Object.entries(overrides)) {
    if (typeof value === 'number' && Number.isFinite(value)) merged[key] = value;
  }
  return merged;
}

/**
 * createSelfRestartWatchdog(deps) → { start(), stop(), snapshot(), _tickForTest() }
 *
 * @param {object}   deps
 * @param {object}   [deps.flags]        { enabled, restartEnabled } — read from the caller, never from env here
 * @param {string}   [deps.dataDir]      CTM data dir; state, evidence and the journal live under it
 * @param {Function} [deps.now]          () => epoch-ms
 * @param {Function} [deps.log]          (event, meta) => void
 * @param {Function} [deps.setInterval]  injected timer (tests pass a fake)
 * @param {Function} [deps.clearInterval]
 * @param {Function} [deps.probeMain]    () => Promise<{ok, failure?, code?, status?}>
 * @param {Function} [deps.probeLan]     () => Promise<Array<{ip, port, ok, failure?, code?, skipped?}>>
 * @param {Function} [deps.probeLanRow]  (row) => Promise<{ip, port, ok, …}> — the production default
 *                                       probe's per-row dial, injectable so a test spies the dial
 * @param {object|Function} [deps.networkInterfaces] the `os.networkInterfaces()` table (or a function
 *                                       returning it); the local-address source the default LAN probe
 *                                       filters against.
 * @param {Function} [deps.outboundRows] () => Array<{kind, state, lastError, lastErrorCode, since}>
 * @param {Function} [deps.lanListeners] () => Array<{ip, port, url, spki}>   (production default probe)
 * @param {Function} [deps.beforeProbe]  () => void — runs at the start of every tick; a throw is REPORTED and never fails the tick
 * @param {number}   [deps.loopbackPort] the primary's own port, for the production /livez probe
 * @param {Function} [deps.hostSuspendWatch] { lastResumeAt() } — resume grace
 * @param {Function} [deps.isShuttingDown] () => boolean
 * @param {Function} [deps.guardSnapshot] () => { blockingCount, blockers } 
 * @param {Function} [deps.restartCtmInProcess] the guarded restart
 * @param {Function} [deps.supervisor]   () => the supervisor kind restart-guard reports, or null 
 * @param {object}   [deps.holdFiles]    { present() => boolean } — the operator hold file 
 * @param {object}   [deps.peer]         optional client { askVantage, askLease }
 * @param {object}   [deps.policy]       dev/test tunable compression, merged over DEFAULTS 
 * @param {object}   [deps.fs]           node:fs-shaped persistence seam (default: node:fs); a test
 *                                       injects a fake to model an fd budget at EMFILE
 */
/**
 * The incident sink holder. The watchdog is constructed in a server-init file that does NOT
 * carry the machine identity, so the sink is installed later — `setIncidentSink(fn, meta)` on the returned API. Kept OUTSIDE
 * `createSelfRestartWatchdog` so the plumbing never counts against that function's own-line budget.
 *
 * `emit` is fire-and-forget: the launcher's `onIncident` is async and may spawn a session, and a tick
 * must never block on — or be aborted by — a launcher failure.
 */
function createIncidentSinkHolder({ log = () => {} } = {}) {
  let sink = null;
  let meta = { machineId: '', synthetic: false };
  return {
    set(fn, options) {
      sink = typeof fn === 'function' ? fn : null;
      if (options && typeof options === 'object') {
        meta = {
          machineId: options.machineId === undefined || options.machineId === null ? '' : String(options.machineId),
          synthetic: options.synthetic === true,
        };
      }
      return sink;
    },
    meta() {
      return meta;
    },
    emit(record) {
      if (!sink) return;
      let out = null;
      try {
        out = sink(record);
      } catch (err) {
        log('self-restart.incident-sink-threw', { level: 'error', key: record && record.key, error: errText(err) });
        return; /* expected: a launcher that throws synchronously is reported, never re-thrown into the tick */
      }
      if (out && typeof out.catch === 'function') {
        out.catch((err) => {
          /* REPORT: an async launcher failure is the launcher's own record (its snapshot carries the
 suppression); the watchdog only names it here so the journal-adjacent log has it*/
          log('self-restart.incident-sink-failed', { level: 'error', key: record && record.key, error: errText(err) });
        });
      }
    },
  };
}

/**
 * (Box side): the hub hand-off the judging runtime re-sends a hub-routed incident with. A peer
 * with no `reportIncident`, or no peer at all, is "no hub" — nothing is ever sent. Kept outside the factory for the same
 * own-line reason as `createIncidentSinkHolder`.
 */
function hubReportIncident(peer) {
  return peer && typeof peer.reportIncident === 'function' ? (incident) => peer.reportIncident(incident) : null;
}

/**
 * the per-tick busyness reading the watchdog OWNS (never read from the state object `S`). The
 * event-loop utilization is measured over the window since the PREVIOUS tick, so a CUMULATIVE
 * snapshot is kept as the baseline — the documented one-argument `eventLoopUtilization(prev)` form
 * needs a cumulative `prev`, and chaining the returned WINDOW object instead smears two windows
 * together (a fully busy loop then reads ~0, so would never fire). The timer lateness is this
 * tick's `at` minus (`prevAt` + the probe interval). `eventLoopUtilization` is injectable (`deps`)
 * so a unit test can drive the busy path deterministically. Kept OUTSIDE `createSelfRestartWatchdog`
 * for the same own-line reason as `createIncidentSinkHolder`.
 */
function createBusyMeter({ eventLoopUtilization, intervalMs } = {}) {
  const read = typeof eventLoopUtilization === 'function'
    ? eventLoopUtilization
    : (...args) => perfHooksPerformance.eventLoopUtilization(...args);
  let base = null;
  let baseAt = null;
  return {
    sample(at) {
      const cumulative = read();
      const window = base ? read(base, cumulative) : null;
      base = cumulative;
      const elu = window && typeof window.utilization === 'number' && Number.isFinite(window.utilization)
        ? window.utilization
        : null;
      const timerLateMs = baseAt == null ? null : at - (baseAt + intervalMs);
      baseAt = at;
      return { elu, timerLateMs };
    },
  };
}

/**
 * Every IPv4 address CURRENTLY assigned to a local interface, as a Set.
 *
 * `networkInterfaces` is the `os.networkInterfaces()`-shaped table (or a function returning it) — the
 * seam the caller injects in tests; production passes nothing and the OS is read. Loopback and other
 * `internal` entries are INCLUDED on purpose: an address is "local" because the kernel still holds it,
 * and the production probe's rows are not all non-loopback (the integration rows dial `127.0.0.1`).
 *
 * WHY NOT `listLanAddresses` (lib/lan-listener.js). That helper answers a DIFFERENT question — which
 * PRIVATE, HARDWARE-BACKED addresses to advertise — and excludes `internal` and non-private rows. It
 * would drop the loopback rows this probe legitimately dials, so it does not fit a pure membership
 * check. Requiring it here would also drag the LAN listener's TLS chain into the watchdog's closure
 * (lib/lan-listener.js's own header explains why its dial-side predicate lives in lib/lan-shared.js).
 * The raw OS table is all this needs.
 *
 * @param {object|Function} [networkInterfaces] the `os.networkInterfaces()` map, a function returning it, or undefined (read the OS)
 * @returns {Set<string>} the assigned IPv4 addresses
 */
function currentLocalAddresses(networkInterfaces) {
  const table = networkInterfaces && typeof networkInterfaces === 'object'
    ? networkInterfaces
    : (typeof networkInterfaces === 'function' ? networkInterfaces() : os.networkInterfaces());
  const set = new Set();
  for (const entries of Object.values(table || {})) {
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (!entry) continue;
      const family = entry.family === 4 || entry.family === 'IPv4' ? 4 : 0;
      if (family !== 4) continue;
      const address = String(entry.address || '').trim();
      if (address) set.add(address);
    }
  }
  return set;
}

/**
 * The production LAN probe's row plan: dial each row whose ip is
 * CURRENTLY assigned to a local interface, and resolve the rest `{ok: null, skipped: true}` without
 * dialling. Module-scope so `createSelfRestartWatchdog` carries none of this logic.
 *
 * INVARIANT: these rows are THIS process's OWN listener rows — the addresses `currentLanListeners()`
 * captured when ITS LAN listener bound (server/init/06.js) — never a pool member's address. That is
 * what bounds the probe to the local machine, so it can never become an arbitrary-address dial.
 *
 * WHY THE LOCAL-ADDRESS FILTER. `_rows` is frozen at bind time (lib/lan-listener.js), so a machine
 * whose address changed — a DHCP renew, a laptop that left the LAN — keeps a STALE ip. Dialling it
 * fails (EHOSTUNREACH / ENETUNREACH / timeout / ECONNREFUSED), which the classifier reads as a LAN
 * fault: a false restart path (the guard logs the host's own address at `probeLanRowDefault`).
 * A row whose ip is gone is NOT dialled and NOT a failure — it is recorded
 * `{ok: null, skipped: true, reason: 'address_gone'}`. The classifier DROPS `skipped` rows
 * (lib/self-restart-policy.js:213), so a tick whose LAN rows are all gone carries no LAN reading at
 * all — exactly as if the process had bound no listener — and is never unhealthy for LAN.
 *
 * @param {Array<{ip, port, spki?}>} rows the listener rows
 * @param {{networkInterfaces?: object|Function, dial: Function, log: Function}} deps
 * @returns {Array<Promise<object>>} one promise per row
 */
function probeLanRows(rows, { networkInterfaces, dial, log }) {
  let local = null;
  try {
    local = currentLocalAddresses(networkInterfaces);
  } catch (err) {
    log('self-restart.lan-addresses-failed', { level: 'warn', error: errText(err) });
    // REPORT: an unreadable interface table cannot prove an address is still local, so nothing is
    // dialled — the safe read. A skipped LAN row is a non-reading, never a fault (no false restart).
  }
  return rows.map((row) => ((local && !local.has(String(row.ip)))
    ? Promise.resolve({ ip: row.ip, port: row.port, ok: null, skipped: true, reason: 'address_gone' })
    : dial(row)));
}

/**
 * guard facts — the blocking count AND the blockers' session ids — resolved LAZILY off ONE
 * snapshot.
 *
 * WHY LAZY. `deps.guardSnapshot()` is not a cheap read: on the box it calls
 * `summarizeRestartGuard(S.sessions.values(), …)` (server/parts/52-restart-guard.js), and every HOSTED
 * session costs two SYNCHRONOUS reads of `/proc/<pid>/cgroup` (lib/restart-survival.js:78-79). Reading
 * it on EVERY tick is what tripped the main-sync-io-budget-exceeded journal line — two reads per
 * hosted session, per tick. The policy reads `ctx.guardBlockingCount` in exactly
 * ONE place — lib/self-restart-policy.js, inside step() — and step() only reaches it after the tick
 * is UNHEALTHY and every earlier gate (trust/supervisor/flag/hold/budget/peer/lease) has passed
 * (the non-unhealthy early return). So a healthy tick never needs the count at all, and a memoised
 * getter means the snapshot runs at most once per tick — never on the ticks that do not ask.
 * `ctx.guardBlockerIds` is read only on the forced-restart branch, right beside the count, and shares
 * the SAME memo so the second read is free. Semantics are unchanged: whenever the policy DOES read
 * either, it reads the value the eager call produced.
 *
 * @param {object} ctx the tick context object to carry the properties
 * @param {Function} readSnapshot () => { blockingCount, blockers } — the eager snapshot reader
 * @returns {object} ctx
 */
function defineLazyGuardFacts(ctx, readSnapshot) {
  let snap = null;
  let done = false;
  const read = () => {
    if (!done) {
      done = true;
      snap = readSnapshot();
    }
    return snap;
  };
  Object.defineProperty(ctx, 'guardBlockingCount', {
    enumerable: true,
    configurable: true,
    get() {
      const s = read();
      if (!s) return 0;
      if (typeof s.blockingCount === 'number') return s.blockingCount;
      if (Array.isArray(s.blockers)) return s.blockers.length;
      return 0;
    },
  });
  // The blocker session ids, for the forced-restart banner. Ids only — never a title or any
  // other user text (the status route resolves titles at serve time; see server/parts/49-mcp-gateway.js).
  Object.defineProperty(ctx, 'guardBlockerIds', {
    enumerable: true,
    configurable: true,
    get() {
      const s = read();
      if (!s || !Array.isArray(s.blockers)) return [];
      return s.blockers
        .map((b) => (b && b.id != null ? String(b.id) : ''))
        .filter((id) => id !== '');
    },
  });
  return ctx;
}

function createSelfRestartWatchdog(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const setIntervalImpl = deps.setInterval || setInterval;
  const clearIntervalImpl = deps.clearInterval || clearInterval;
  const flags = deps.flags || {};
  const fsImpl = deps.fs || fs;
  const policyDoc = normalizePolicy(deps.policy);
  const dataDir = deps.dataDir || null;
  const statePath = dataDir ? path.join(dataDir, STATE_DIR, STATE_FILE) : null;
  const journalPath = dataDir ? path.join(dataDir, STATE_DIR, JOURNAL_FILE) : null;
  const busyMeter = createBusyMeter({ eventLoopUtilization: deps.eventLoopUtilization, intervalMs: policyDoc.PROBE_INTERVAL_MS });

  const supervisorOf = typeof deps.supervisor === 'function'
    ? deps.supervisor
    : () => restartSupervisorOf({ env: deps.env || {}, platform: deps.platform || process.platform });

  const fdEvidence = deps.fdEvidence || createFdEvidence({
    now,
    append: deps.appendJournal,
  });

  let state = policy.initialState(now());
  let timer = null;
  let stopped = false;
  let ticks = 0;
  let lastTick = null;
  let lastEvidence = null;
  let lastPeer = null;
  let lastLease = null;
  let lastRoleClass = 'interactive';
  let fdSample = { count: null, limit: null, pct: null, warn: false, at: null };
  let fdPressureCapturedAt = 0;
  const recentReceipts = [];
  let inited = null;
  let pending = Promise.resolve();

  // ------------------------------------------------------------------ state persistence

  async function readState() {
    if (!statePath) return policy.initialState(now());
    try {
      const raw = await fsImpl.promises.readFile(statePath, 'utf8');
      return policy.normalizeState(JSON.parse(raw), now());
    } catch (err) {
      if (err && err.code === 'ENOENT') return policy.initialState(now());
      log('self-restart.state-read-failed', { error: errText(err) });
      return policy.initialState(now()); /* expected: an unreadable or corrupt state must never block the watchdog */
    }
  }

  const restartReserve = []; // safety: → RESTART_RESERVE_FDS, armed/released by the helpers above
  // async twin of writeStateFileSync(); the reserve lets it survive EMFILE.
  const writeState = () => writeStateFile(fsImpl, statePath, state, log, restartReserve);

  /**
   * Seed the receipt ring with the journal's last row so the snapshot still names the capture that
   * preceded this boot. The read goes through lib/lifecycle-journal.js — the
   * module that owns the journal (and never throws) — which reads a bounded tail rather than the
   * whole file. The ring fills to RECENT_RECEIPTS_MAX as this process captures.
   */
  function seedReceipts() {
    if (!journalPath) return;
    const row = readLastLifecycleLine(journalPath);
    if (row && typeof row === 'object') noteReceipt(row);
  }

  function noteReceipt(row) {
    recentReceipts.push(row);
    while (recentReceipts.length > RECENT_RECEIPTS_MAX) recentReceipts.shift();
  }

  // ------------------------------------------------------------------ Judging

  /** one journal row for an outcome / promotion. Best-effort, never throws. */
  function journalLine(row) {
    if (!journalPath) return;
    appendLifecycleLine(journalPath, row);
  }

  /**
   * Read the capture the pending verdict named. The file is `<dataDir>/self-restart/<evidenceId>.json`
   * (lib/fd-evidence.js writes `<evidenceId>.json`). A missing file means "unknown", never a crash.
   */
  async function readEvidence(evidenceId) {
    if (!dataDir || !evidenceId) return null;
    const file = path.join(dataDir, STATE_DIR, `${evidenceId}.json`);
    try {
      return JSON.parse(await fsImpl.promises.readFile(file, 'utf8'));
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      log('self-restart.evidence-read-failed', { error: errText(err) });
      return null; /* expected: an unreadable or corrupt evidence file is "unknown", never a crash */
    }
  }

  // The judging table itself (boot judgement, shadow memory, recurred relabel, hourly promotion,
  // the recent-tick ring and the snapshot rates) lives in lib/self-restart-judging.js, pure in its
  // sequencing. This file owns the I/O it drives — the evidence read, the journal append, the atomic
  // state write — and the live state it mutates, all injected here.
  const incidents = createIncidentSinkHolder({ log });
  const judging = createJudgingRuntime({
    getState: () => state,
    persist: writeState,
    readEvidence,
    journal: journalLine,
    log,
    now,
    incident: incidents,
    fdPct: () => fdSample.pct,
    supervisorPresent: () => supervisorOf() != null,
    // (Box side): the hub hand-off the judging runtime re-sends a hub-routed incident with.
    reportIncident: hubReportIncident(deps.peer),
  });

  // ------------------------------------------------------------------ probes 

  /** (a): open and close one fd. At EMFILE this call itself raises the errno we are hunting. */
  async function probeFdDefault() {
    try {
      const handle = await fsImpl.promises.open('/dev/null', 'r');
      await handle.close();
      return { ok: true, code: null };
    } catch (err) {
      const code = (err && err.code) || null;
      if (code) fdEvidence.noteError(code, 'probe.fd');
      return { ok: false, code }; /* expected: the errno IS the reading */
    }
  }

  function withDeadline(promise, ms, onTimeout) {
    return new Promise((resolve) => {
      let done = false;
      /* deadline-exempt: the per-DIAL probe deadline (PROBE_TIMEOUT_MS) and the second-vantage ask deadline — one per in-flight probe, unref'd, cleared the instant that dial settles; not a recovery or resume wait */
      const timerRef = setTimeout(() => {
        if (done) return;
        done = true;
        resolve(onTimeout());
      }, ms);
      if (timerRef && typeof timerRef.unref === 'function') timerRef.unref();
      Promise.resolve(promise).then((value) => {
        if (done) return;
        done = true;
        clearTimeout(timerRef);
        resolve(value);
      }, () => {
        if (done) return;
        done = true;
        clearTimeout(timerRef);
        resolve({ ok: false, failure: 'other', code: null });
      });
    });
  }

  /** (b): one loopback GET /livez pinned DIRECT, bounded by PROBE_TIMEOUT_MS. */
  function probeMainDefault() {
    const port = deps.loopbackPort;
    if (!port) return Promise.resolve({ ok: true, failure: null, code: null, skipped: true });
    return withDeadline(new Promise((resolve) => {
      const req = http.request({
        host: '127.0.0.1', port, path: LIVEZ_PATH, method: 'GET', agent: directAgent('http:'),
        timeout: DEFAULTS.PROBE_TIMEOUT_MS,
      }, (res) => {
        res.resume();
        const status = Number(res.statusCode) || 0;
        // A response at all proves the listener answered; anything but 2xx is "unclassified".
        resolve(status === 200
          ? { ok: true, failure: null, code: null, status }
          : { ok: false, failure: 'other', code: null, status });
      });
      req.on('timeout', () => {
        req.destroy();
        resolve({ ok: false, failure: 'timeout', code: 'ETIMEDOUT' });
      });
      req.on('error', (err) => resolve({ ok: false, ...classifyNetFailure(err) }));
      req.end();
    }), DEFAULTS.PROBE_TIMEOUT_MS, () => ({ ok: false, failure: 'timeout', code: 'ETIMEDOUT' }));
  }

  /**
   * A direct (proxy-opt-out) agent whose own connection IS the TLS socket this probe already
   * handshaked and SPKI-checked. `http.request` prefers an Agent's `createConnection` over the
   * options' (MEASURED on node v25; the same trap lib/peer-transport.js documents), so an explicit
   * `false` agent did NOT pin the dial: node replaced it with a fresh private agent and opened a
   * SECOND, PLAINTEXT TCP connection to the HTTPS port, silently skipping the SPKI check.
   */
  function pinnedDirectAgent(connect) {
    const agent = directAgent('http:');
    agent.createConnection = connect;
    return agent;
  }

  function probeLanRowDefault(row) {
    return withDeadline(new Promise((resolve) => {
      const socket = tls.connect({
        host: row.ip, port: row.port, rejectUnauthorized: false, servername: undefined,
      }, () => {
        const peer = spkiOf(socket.getPeerCertificate());
        if (row.spki && peer && peer !== row.spki) {
          socket.destroy();
          resolve({ ip: row.ip, port: row.port, ok: false, failure: 'other', code: 'SPKI_MISMATCH' });
          return;
        }
        const req = http.request({
          host: row.ip, port: row.port, path: IDENTITY_PATH, method: 'GET',
          agent: pinnedDirectAgent(() => socket), timeout: DEFAULTS.PROBE_TIMEOUT_MS,
        }, (res) => {
          res.resume();
          resolve({ ip: row.ip, port: row.port, ok: true, failure: null, code: null, status: Number(res.statusCode) || 0 });
        });
        req.on('timeout', () => {
          req.destroy();
          resolve({ ip: row.ip, port: row.port, ok: false, failure: 'timeout', code: 'ETIMEDOUT' });
        });
        req.on('error', (err) => resolve({ ip: row.ip, port: row.port, ok: false, ...classifyNetFailure(err) }));
        req.end();
      });
      socket.on('error', (err) => resolve({ ip: row.ip, port: row.port, ok: false, ...classifyNetFailure(err) }));
    }), DEFAULTS.PROBE_TIMEOUT_MS, () => ({ ip: row.ip, port: row.port, ok: false, failure: 'timeout', code: 'ETIMEDOUT' }));
  }

  // (c): dial this process's own LAN rows; `probeLanRows` owns the local-address rule.
  function probeLanDefault() {
    const rows = typeof deps.lanListeners === 'function' ? (deps.lanListeners() || []) : [];
    if (!rows.length) return Promise.resolve([]);
    const dial = typeof deps.probeLanRow === 'function' ? deps.probeLanRow : probeLanRowDefault;
    return Promise.all(probeLanRows(rows, { networkInterfaces: deps.networkInterfaces, dial, log }));
  }

  async function collectProbes() {
    // The dev/test fault seam (lib/self-restart-fault.js) re-takes the fds a
    // live process frees, so the probe below sees a genuinely exhausted process. It runs HERE — before
    // the fd probe — because it is `deps.beforeProbe`, and a throw from it is REPORTED and never fails
    // the tick (the seam is a diagnostic; it must not be able to take the detector down with it).
    if (typeof deps.beforeProbe === 'function') {
      try {
        deps.beforeProbe();
      } catch (err) {
        log('self-restart.before-probe-failed', { level: 'warn', error: errText(err) });
        /* REPORT: a top-up that throws is logged; probing and classification continue below */
      }
    }
    const probeMain = typeof deps.probeMain === 'function' ? deps.probeMain : probeMainDefault;
    const probeLan = typeof deps.probeLan === 'function' ? deps.probeLan : probeLanDefault;
    const outboundRows = typeof deps.outboundRows === 'function' ? deps.outboundRows : () => [];
    const fd = deps.probeFd ? await deps.probeFd() : await probeFdDefault();
    const [main, lan] = await Promise.all([probeMain(), probeLan()]);
    let outbound = [];
    try {
      outbound = outboundRows() || [];
    } catch (err) {
      log('self-restart.outbound-rows-failed', { error: errText(err) });
      /* expected: a status reader that throws must not stop the tick */
    }
    return { fd, main, lan, outbound };
  }

  // ------------------------------------------------------------------ fd pressure

  async function sampleFd(at) {
    try {
      const counted = fdEvidence.count();
      const lim = fdEvidence.limit();
      const pct = typeof counted.count === 'number' && typeof lim.soft === 'number' && lim.soft > 0
        ? Math.round((counted.count / lim.soft) * 1000) / 1000
        : null;
      fdSample = {
        count: counted.count, limit: { soft: lim.soft, hard: lim.hard }, pct,
        warn: pct != null && pct >= DEFAULTS.FD_WARN_PCT, at,
      };
      if (pct != null && pct >= DEFAULTS.FD_CAPTURE_PCT && at - fdPressureCapturedAt >= DEFAULTS.PRESSURE_CAPTURE_EVERY_MS) {
        fdPressureCapturedAt = at;
        log('self-restart.fd-pressure', { level: 'warn', pct, count: counted.count, limit: lim.soft });
      } else if (fdSample.warn) {
        log('self-restart.fd-warn', { level: 'warn', pct, count: counted.count, limit: lim.soft });
      }
    } catch (err) {
      log('self-restart.fd-sample-failed', { error: errText(err) });
      /* expected: an fd sample that cannot be taken leaves the last one in place */
    }
  }

  // ------------------------------------------------------------------ role class 

  function roleClassOf(at) {
    if (hubLinkLatch.everHubLinkedAt() > 0) return 'box';
    const last = state.lastRoleClass;
    if (last && last.value === 'box' && typeof last.at === 'number'
      && at - last.at < DEFAULTS.ESCALATION_AUTO_CLEAR_MS) {
      return 'box';
    }
    return 'interactive';
  }

  // ------------------------------------------------------------------ the vantage answers

  async function askPeer(action) {
    const peer = deps.peer;
    if (!peer || typeof peer.askVantage !== 'function') return { verdict: 'no_peer', at: now(), hubs: [] };
    const answer = await withDeadline(
      Promise.resolve(peer.askVantage({ cause: action.cause })).catch((err) => {
        log('self-restart.peer-ask-failed', { error: errText(err) });
        return { verdict: 'no_peer', hubs: [] }; /* expected: an unreachable hub is exactly no_peer */
      }),
      DEFAULTS.VANTAGE_DEADLINE_MS,
      () => ({ verdict: 'no_peer', hubs: [] }),
    );
    return { ...answer, at: (answer && answer.at) || now() };
  }

  async function askLease(action) {
    const peer = deps.peer;
    if (!peer || typeof peer.askLease !== 'function') return { verdict: 'local_fallback', at: now(), hubs: [] };
    const answer = await withDeadline(
      Promise.resolve(peer.askLease({ cause: action.cause, restartId: action.restartId || null })).catch((err) => {
        log('self-restart.lease-ask-failed', { error: errText(err) });
        return { verdict: 'local_fallback', hubs: [] }; /* expected: no hub link means the local budget alone decides */
      }),
      DEFAULTS.VANTAGE_DEADLINE_MS,
      () => ({ verdict: 'local_fallback', hubs: [] }),
    );
    return { ...answer, at: (answer && answer.at) || now() };
  }

  // ------------------------------------------------------------------ actions

  async function performCapture(action, probes) {
    const listeners = typeof deps.lanListeners === 'function' ? (deps.lanListeners() || []) : null;
    const res = fdEvidence.capture({
      verdict: { cause: action.cause, streak: state.streak.count, firstAt: state.streak.firstAt, ticks: [] },
      listeners,
      outbound: probes.outbound,
      dataDir,
    });
    lastEvidence = {
      evidenceId: res.evidenceId, at: now(), cause: action.cause,
      fd: { count: fdSample.count, limit: fdSample.limit, pct: fdSample.pct, kinds: null },
      path: res.path, bytes: res.bytes, error: res.error,
    };
    noteReceipt({
      at: lastEvidence.at, evidenceId: res.evidenceId, cause: action.cause,
      fdCount: fdSample.count, fdPct: fdSample.pct, bytes: res.bytes, path: res.path,
    });
    log('self-restart.evidence', { level: 'warn', cause: action.cause, evidenceId: res.evidenceId, error: res.error });
  }

  async function performRestart(action, ctx) {
    // The policy has already closed the verdict and recorded the restart, so the cause, the verdict
    // time and the evidence id are read from `pendingJudgement` (and the newest restart row).
    const pending = state.pendingJudgement || null;
    const row = state.restarts.length ? state.restarts[state.restarts.length - 1] : null;
    const req = {
      reason: `self-restart:${action.cause}`,
      method: 'self-watchdog',
      requester: { source: 'self-watchdog', action: 'self-watchdog', pid: process.pid },
      force: action.force === true,
      openTurnHoldWaived: false,
      request: {
        verdict: { cause: action.cause, verdictAt: pending ? pending.verdictAt : null },
        evidenceId: (pending && pending.evidenceId) || (row && row.evidenceId) || null,
      },
    };
    // The recurred relabel and its incident must be DURABLE *before* the
    // restart is requested. An accepted restart drains and stops this process, so a relabel left to
    // the post-loop awaits would race the process exit. The policy has already closed this tick's
    // verdict when a restart cleared it, so the restart action's `cause` names the verdict; a verdict
    // that pre-existed the tick (`ctx.hadVerdict`) belongs to an earlier process and is not relabelled.
    if (ctx.relabelled !== true && ctx.hadVerdict !== true) {
      await judging.relabelIfRecurred({ cause: action.cause }, ctx.now);
      ctx.relabelled = true;
    }
    const restartCtmInProcess = deps.restartCtmInProcess;
    if (typeof restartCtmInProcess !== 'function') {
      log('self-restart.no-restart-fn', { level: 'error', cause: action.cause });
      return;
    }
    // safety: release the reserve and take the durable write SYNCHRONOUSLY, with no await or
    // yield between the two — the restart row (budget) and pendingJudgement must already be on disk
    // when the relaunched process reads state, or it restarts blind and flaps.
    // Both the release and the write are sync calls, so nothing else can take the freed fds first.
    releaseRestartReserve(fsImpl, restartReserve);
    writeStateFileSync(fsImpl, statePath, state, log);
    let out = null;
    try {
      out = restartCtmInProcess(req);
    } catch (err) {
      log('self-restart.restart-threw', { level: 'error', error: errText(err) });
      return; /* expected: a restart primitive that throws is reported, never re-thrown into the timer */
    }
    const restartId = (out && out.restartId) || null;
    if (row) row.restartId = restartId;
    if (state.pendingJudgement) state.pendingJudgement.restartId = restartId;
    await writeState();
    log('self-restart.restart', {
      level: 'warn', cause: action.cause, force: action.force === true,
      accepted: !!(out && out.accepted), restartId,
    });
    if (out && out.accepted) stop();
  }

  /** @returns {boolean} true when the tick is finished (a terminal action or a restart). */
  async function performAction(action, probes, ctx) {
    switch (action.type) {
      case 'capture':
        await performCapture(action, probes);
        ctx.evidenceId = lastEvidence && lastEvidence.evidenceId;
        return false;
      case 'ask_peer':
        ctx.peer = await askPeer(action);
        lastPeer = ctx.peer;
        return false;
      case 'ask_lease':
        ctx.lease = await askLease(action);
        lastLease = ctx.lease;
        return false;
      case 'restart':
        await performRestart(action, ctx);
        return true;
      default: {
        // shadow | detect_only | suppressed_by_hold | defer | escalate | hold | cancel_hold
        await writeState();
        log(`self-restart.${action.type}`, { level: 'info', cause: action.cause, reason: action.reason });
        return true;
      }
    }
  }

  // ------------------------------------------------------------------ the tick

  function readGuardSnapshot() {
    if (typeof deps.guardSnapshot !== 'function') return null;
    try {
      return deps.guardSnapshot() || null;
    } catch (err) {
      log('self-restart.guard-snapshot-failed', { error: errText(err) });
      return null; /* expected: a guard that cannot answer is "no blockers", the conservative read */
    }
  }

  function holdFilePresent() {
    const holdFiles = deps.holdFiles;
    if (!holdFiles) return false;
    try {
      if (typeof holdFiles.present === 'function') return holdFiles.present() === true;
      if (typeof holdFiles === 'function') return holdFiles() === true;
      return false;
    } catch (err) {
      log('self-restart.hold-file-failed', { error: errText(err) });
      return false; /* expected: an unreadable hold file must not by itself stop restarts forever */
    }
  }

  async function runTick() {
    if (stopped) return null;
    ticks += 1;
    const at = now();
    const busy = busyMeter.sample(at);
    await sampleFd(at);
    const probes = await collectProbes();
    const roleClass = roleClassOf(at);
    lastRoleClass = roleClass;

    const ctx = {
      now: at,
      ...busy, // the watchdog's OWN per-tick elu + timerLateMs readings, never from S
      bootAt: typeof deps.bootAt === 'number' ? deps.bootAt : null,
      lastResumeAt: typeof deps.lastResumeAt === 'function' ? deps.lastResumeAt() : null,
      shuttingDown: typeof deps.isShuttingDown === 'function' ? deps.isShuttingDown() === true : false,
      supervisor: supervisorOf(),
      restartEnabled: flags.restartEnabled !== false,
      holdFilePresent: holdFilePresent(),
      roleClass,
      fd: { count: fdSample.count, limit: fdSample.limit, pct: fdSample.pct },
      evidenceId: null,
      peer: null,
      lease: null,
      trust: state.trust,
      policy: policyDoc,
    };
    // LAZY: never walked on a tick the policy does not ask — see defineLazyGuardFacts.
    defineLazyGuardFacts(ctx, readGuardSnapshot);

    const tick = policy.classifyTick(
      { fd: probes.fd, main: probes.main, lan: probes.lan, outbound: probes.outbound },
      ctx,
    );

    // The pending verdict we are here to judge is the one a PREVIOUS process left behind — never one
    // this tick's own restart just wrote (that process is stopping; the next boot judges it).
    const pendingAtTickStart = state.pendingJudgement;
    const hadVerdict = !!state.verdict;
    // Threaded into ctx so the restart action path (performRestart) can relabel THIS tick's verdict
    // before it requests the restart — see the relabelling note there.
    ctx.hadVerdict = hadVerdict;

    let action = null;
    for (let i = 0; i < MAX_STEPS_PER_TICK; i += 1) {
      const out = policy.step(state, tick, ctx);
      state = out.state;
      action = out.action;
      if (!action) break;
      const done = await performAction(action, probes, ctx);
      if (done) break;
    }

    // ------------------------------------------------------------------ Judging
    // Relabel a verdict opened THIS tick even when the step loop ended in a restart
    // that cleared state.verdict — the restart action's cause names the verdict then. A
    // restart action path already relabelled durably before requesting the restart (ctx.relabelled),
    // so this post-loop call covers only the no-restart case (a verdict that survived the loop).
    const openedVerdict = !hadVerdict && ctx.relabelled !== true
      ? (state.verdict || (action && action.type === 'restart' ? { cause: action.cause } : null))
      : null;
    if (openedVerdict) await judging.relabelIfRecurred(openedVerdict, at);
    judging.noteTick(tick, at);
    if (action && action.type === 'shadow' && state.verdict) {
      judging.rememberShadow(state.verdict, ctx.peer, at);
    }
    // (i): the escalate action this tick took (local budget or pool_cap) opens one incident.
    await judging.noteAction(action, at);
    await judging.judgeShadowVerdicts(at);
    // (iii): a shadow fault still unhealthy SHADOW_ESCALATE_MS after its verdict.
    await judging.escalateShadows(at);
    // Close the open incident on recovery/expiry, then re-send it to the
    // hub while it is unacked — in that order, so a closed incident is never sent again.
    await judging.incidentTick(at);
    await judging.judgePendingTick(pendingAtTickStart, at, tick);
    await judging.promoteTick(at);

    lastTick = { at, kind: tick.kind, cause: tick.cause, reason: tick.reason, action: action ? action.type : null };
    return lastTick;
  }

  // ------------------------------------------------------------------ lifecycle

  /** Read the v2 state, seed the receipt ring and judge any inherited verdict, exactly once. */
  function ensureInit() {
    if (!inited) {
      // safety: the shared bootstrap both start() and the test's _tickForTest() reach, so the
      // restart reserve exists before the first tick on every path. Idempotent (start() calls it too).
      try { openRestartReserve(fsImpl, restartReserve, log); } catch (err) { log('self-restart.restart-reserve-failed', { level: 'warn', error: errText(err) }); }
      inited = (async () => {
        state = await readState();
        await seedReceipts();
        await judging.bootJudgement();
      })();
    }
    return inited;
  }

  /** Ticks never overlap: each waits for the one before it (a slow probe must not race itself). */
  function scheduleTick() {
    pending = pending.then(() => runTick()).catch((err) => {
      log('self-restart.tick-failed', { level: 'error', error: errText(err) });
      /* expected: one bad tick is logged; probing continues on the next cadence  */
    });
    return pending;
  }

  function start() {
    if (timer != null || stopped) return 0;
    try {
      fdEvidence.openReserve(); // the 16-fd reserve exists before the first tick needs it
    } catch (err) {
      log('self-restart.reserve-failed', { level: 'warn', error: errText(err) });
      /* expected: a machine already at its limit cannot reserve; probing still proceeds */
    }
    try {
      openRestartReserve(fsImpl, restartReserve, log); // safety: the write's own 4-fd reserve, held until it writes
    } catch (err) {
      log('self-restart.restart-reserve-failed', { level: 'warn', error: errText(err) });
      /* expected: a machine already at its limit cannot reserve; the sync write reports for itself */
    }
    pending = pending.then(() => ensureInit()).then(() => runTick()).catch((err) => {
      log('self-restart.boot-failed', { level: 'error', error: errText(err) });
      /* expected: a failed first tick must not reject into an unhandled promise */
    });
    timer = setIntervalImpl(() => {
      pending = pending.then(() => ensureInit()).then(() => runTick()).catch((err) => {
        log('self-restart.tick-failed', { level: 'error', error: errText(err) });
        /* expected: one bad tick is logged; probing continues on the next cadence  */
      });
    }, policyDoc.PROBE_INTERVAL_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return 1;
  }

  function stop() {
    stopped = true;
    if (timer != null) {
      clearIntervalImpl(timer);
      timer = null;
    }
    releaseRestartReserve(fsImpl, restartReserve); // safety: never leave the reserve open past the watchdog
    return 1;
  }

  function stateLabel() {
    if (state.escalated) return 'escalated';
    if (state.verdict && state.verdict.heldSince != null) return 'holding';
    if (state.verdict && lastTick && lastTick.action === 'defer') return 'deferred';
    if (state.streak && state.streak.count > 0) return 'suspect';
    return 'watching';
  }

  function budgetView() {
    const at = now();
    const rows = state.restarts.filter((row) => row && typeof row.at === 'number' && row.at > at - DEFAULTS.BUDGET_WINDOW_MS);
    const last = rows.reduce((acc, row) => (acc == null || row.at > acc ? row.at : acc), null);
    return {
      used: rows.length,
      max: DEFAULTS.MAX_SELF_RESTARTS,
      windowMs: DEFAULTS.BUDGET_WINDOW_MS,
      nextAllowedAt: last == null ? null : last + policyDoc.MIN_INTERVAL_MS,
    };
  }

  function snapshot() {
    const enabled = flags.enabled !== false;
    const at = now();
    const judged = judging.stats(at);
    const body = {
      enabled,
      mode: !enabled ? 'off' : (flags.restartEnabled === false ? 'detect_only' : 'restart'),
      supervisor: supervisorOf(),
      roleClass: lastRoleClass,
      state: stateLabel(),
      streak: { ...state.streak },
      lastTick,
      fd: { ...fdSample },
      budget: budgetView(),
      escalated: state.escalated,
      holdFile: holdFilePresent(),
      lastEvidence,
      recentReceipts: recentReceipts.slice(),
      trust: state.trust,
      peer: lastPeer,
      lease: lastLease,
      ticks,
      // The trust map (mode/since/reason per cause), the outcome rates, and the alarm input.
      outcomes: judged.outcomes,
      pendingJudgement: state.pendingJudgement,
      falseAlarmUntil: judged.falseAlarmUntil,
      // The restart false-outcome row the banner item
      // describes (WHEN/cause), passed through so golden-signals can build self_restart_false's item.
      lastFalseRestart: judged.lastFalseRestart,
      // The open incident  — the `self_restart_incident` alarm input.
      incident: state.incident || null,
    };
    let json = JSON.stringify(body);
    if (Buffer.byteLength(json, 'utf8') > SNAPSHOT_MAX_BYTES) {
      body.recentReceipts = body.recentReceipts.slice(-2);
      json = JSON.stringify(body);
    }
    return body;
  }

  /** One tick, awaited end to end. Tests drive the machine with this and an injected clock. */
  async function _tickForTest() {
    await ensureInit();
    await scheduleTick();
    return lastTick;
  }

  // `setIncidentSink(fn, meta)` is the holder's own `set`: the wiring file installs the
  // launcher after construction, because it — not this factory — knows the machine id the incident key
  // needs. Stopping the watchdog does not uninstall it; the sink outlives a stopped timer.
  return { start, stop, snapshot, setIncidentSink: incidents.set, _tickForTest };
}

module.exports = { createSelfRestartWatchdog };
