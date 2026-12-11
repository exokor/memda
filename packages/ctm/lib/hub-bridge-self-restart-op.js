'use strict';

// The HUB side of the second vantage and the pool lease.
//
// The four ops (`selfRestart.vantage`, `selfRestart.lease`, `selfRestart.incident`,
// `selfRestart.agentLease`) are admitted ONLY from an authenticated CONTROL link: their identity is
// the link's attested machine id (`callCtx.machineInstanceId`), NEVER an argument. They are therefore
// registered `tier: 'none'` (membership authorizes the call — lib/hub-bridge-access.js `decide()`
// allows `none` and refuses an empty caller session for every other tier) and `machineScoped: true`
// (lib/hub-bridge.js `handleRequest` skips the caller-session ownership proof for exactly these ops;
// an id-less link is still refused). They ride the EXISTING hub control websocket, so no new
// transport and no new frame type is added.
//
// The pool ledger lives at `<dataDir>/self-restart/pool-ledger.json`, written atomically
// (tmp + rename, via the shared platform seam) and pruned to a 24 h window on every touch. The SAME
// ledger is used in-process by this machine's own restarts (`localLease` / `localAgentLease`), so a
// hub's own restart is spaced against its boxes ("The hub's own restarts take a lease
// in-process from the same ledger"). The file is re-read on every call and the module keeps NO
// in-memory row cache, so re-creating the ops over the same dir observes exactly the same rows
// and two instances over one dir cannot diverge on WHAT they read.
//
// Production uses exactly ONE instance per process (`getSharedSelfRestartOps`), so the op path and
// this machine's own in-process pair also share one serialising write chain — see that function.
//
// Caps: a restart lease is refused `pool_spacing` when
// ANOTHER machine was granted one inside POOL_SPACING_MS (15 min), or `pool_cap` when the pool holds
// POOL_DAILY_CAP (6) grants in the last 24 h. An agent lease is refused `per_key` when the same key
// already launched inside AGENT_PER_KEY_MS (24 h), or `pool_cap` when the pool holds
// AGENT_POOL_DAILY_CAP (3) launches in the last 24 h.

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { writeFileAtomic } = require('@memda/shared/platform/fs-replace');
const { DEFAULTS } = require('./self-restart-policy');

// The pool-wide frequency limit and its window. These two are the RESTART lease's own
// numbers (the pool ledger), not the agent caps, so they live here — nothing else in the
// tree reads them — and DEFAULTS does not carry them.
const POOL_SPACING_MS = 15 * 60_000;
const POOL_DAILY_CAP = 6;
// Rows older than this window are pruned on every read.
const LEDGER_WINDOW_MS = 24 * 3600_000;
// The agent escalation caps. ONE source for them: the launcher
// (lib/self-restart-agent.js), the policy and this hub op module all read the SAME DEFAULTS values,
// so a dev/test compression or a future change cannot drift between the two halves of the pool. The
// names stay exported (tests import them) and are aliases of the DEFAULTS values, never copies.
const AGENT_PER_KEY_MS = DEFAULTS.AGENT_PER_KEY_MS;
const AGENT_POOL_DAILY_CAP = DEFAULTS.AGENT_POOL_DAILY_CAP;
const AGENT_LOCAL_DAILY_CAP = DEFAULTS.AGENT_LOCAL_DAILY_CAP;
// An incident is at most 64 KiB (the hub bridge's own ARGS_MAX_BYTES is 256 KiB).
const INCIDENT_MAX_BYTES = 64 * 1024;
// One fresh probe of the caller's own row, with a 3 s deadline (DEFAULT_TIMEOUT_MS
// in lib/machine-registry/parts/01-probe-agent.js:35 is the same 3000).
const PROBE_TIMEOUT_MS = 3000;

const LEDGER_VERSION = 1;
const SELF_RESTART_DIR = 'self-restart';
const LEDGER_FILE = 'pool-ledger.json';
const INCIDENTS_DIR = 'incidents';

const VANTAGE_OP = 'selfRestart.vantage';
const LEASE_OP = 'selfRestart.lease';
const INCIDENT_OP = 'selfRestart.incident';
const AGENT_LEASE_OP = 'selfRestart.agentLease';
const SELF_RESTART_OPS = Object.freeze([VANTAGE_OP, LEASE_OP, INCIDENT_OP, AGENT_LEASE_OP]);

const GRANT_VERDICTS = Object.freeze(['granted', 'pool_spacing', 'pool_cap']);
const AGENT_GRANT_VERDICTS = Object.freeze(['granted', 'per_key', 'pool_cap']);

function noop() {}

function errText(err) {
  return (err && err.message) || String(err);
}

/** A protocol-shaped refusal, the shape lib/hub-bridge.js maps into its error frame. */
function refused(code, message) {
  return Object.assign(new Error(message || code), { code });
}

function byteLength(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value === undefined ? null : value), 'utf8');
  } catch {
    return Infinity; // expected: an args object that cannot be serialised can never be stored
  }
}

/**
 * (the same rule lib/session-index-transfer-op.js applies): a CLEAN machine id (`[A-Za-z0-9-]`,
 * within 64 chars) is a file stem verbatim; a DIRTY or over-long id is its sanitized prefix plus the
 * first 12 hex of its sha256, so two ids that sanitize alike never collide on one incident file.
 */
function machineStem(machineId) {
  const id = String(machineId || '');
  const clean = /^[A-Za-z0-9-]{1,64}$/.test(id);
  if (clean) return id;
  const safe = id.replace(/[^A-Za-z0-9-]/g, '-').slice(0, 52);
  return `${safe}-${crypto.createHash('sha256').update(id).digest('hex').slice(0, 12)}`;
}

/** An empty, well-formed ledger. */
function emptyLedger() {
  return { v: LEDGER_VERSION, restarts: [], agents: [] };
}

/** Coerce an arbitrary parsed value into the ledger shape, dropping anything malformed. */
function normalizeLedger(raw) {
  if (!raw || typeof raw !== 'object') return emptyLedger();
  const restarts = Array.isArray(raw.restarts) ? raw.restarts.filter((row) => row && typeof row === 'object') : [];
  const agents = Array.isArray(raw.agents) ? raw.agents.filter((row) => row && typeof row === 'object') : [];
  return { v: LEDGER_VERSION, restarts: [...restarts], agents: [...agents] };
}

/** Keep only rows inside the rolling 24 h window (compared against the hub clock). */
function pruneLedger(ledger, at) {
  const fresh = (row) => typeof row.grantedAt === 'number' && at - row.grantedAt < LEDGER_WINDOW_MS;
  return {
    v: LEDGER_VERSION,
    restarts: ledger.restarts.filter(fresh),
    agents: ledger.agents.filter(fresh),
  };
}

/**
 * The pool verdict for one restart grant request. `pool_cap` is evaluated first (a pool that
 * has spent its daily budget escalates, whatever the spacing says), then cross-machine spacing — a
 * machine's OWN earlier grant never blocks it (the local budget governs that), only ANOTHER
 * machine's does.
 */
function restartVerdict(ledger, machineId, at, spacingMs, dailyCap) {
  const window = ledger.restarts.filter((row) => at - row.grantedAt < LEDGER_WINDOW_MS);
  if (window.length >= dailyCap) return 'pool_cap';
  if (window.some((row) => String(row.machineId || '') !== machineId && at - row.grantedAt < spacingMs)) {
    return 'pool_spacing';
  }
  return 'granted';
}

/** The pool verdict for one agent grant request — per key first, then the pool daily cap. */
function agentVerdict(ledger, machineId, key, at, cap, perKeyMs) {
  const window = ledger.agents.filter((row) => at - row.grantedAt < perKeyMs);
  if (window.some((row) => String(row.machineId || '') === machineId && String(row.key || '') === key)) return 'per_key';
  if (window.length >= cap) return 'pool_cap';
  return 'granted';
}

/**
 * The hub-side op family. Returns the four op definitions plus this machine's own
 * `localLease` / `localAgentLease` (the in-process half of each lease) and a `snapshot()`.
 *
 * deps:
 *   dataDir          the hub's data dir (default lib/data-dir.js getDataDir())
 *   now              clock, default Date.now
 *   log              `(event, meta)` diagnostics sink, default noop
 *   selfInstanceId   `() => string` — THIS machine's id, for its own in-process grants (default
 *                    lib/instance-identity-access.js getCachedInstanceId, fail-closed to '')
 *   listMachines     `() => Array<row>` — the registry rows the vantage probe dials (default
 *                    lib/machine-registry.js listMachines({ db }) through the owner-proxied reader)
 *   probe            `(row, { timeoutMs }) => Promise<{ ok, code?, url? }>` — the single-machine
 *                    manifest probe (default lib/machine-registry/parts/01-probe-agent.js
 *                    _probeMachineManifest; no new HTTP route)
 *   onIncident       `(incident, { machineId }) => void` — the hub's agent hand-off hook;
 *                    default logs only; production installs the real launcher
 *   spacingMs / poolDailyCap / agentPerKeyMs / agentPoolDailyCap  caps (defaults above)
 */
function createSelfRestartOps(deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const now = typeof d.now === 'function' ? d.now : Date.now;
  const log = typeof d.log === 'function' ? d.log : noop;
  const dataDir = typeof d.dataDir === 'string' && d.dataDir
    ? d.dataDir
    : require('./data-dir').getDataDir();
  const spacingMs = Number.isFinite(d.spacingMs) ? d.spacingMs : POOL_SPACING_MS;
  const poolDailyCap = Number.isFinite(d.poolDailyCap) ? d.poolDailyCap : POOL_DAILY_CAP;
  const agentPerKeyMs = Number.isFinite(d.agentPerKeyMs) ? d.agentPerKeyMs : AGENT_PER_KEY_MS;
  const agentPoolDailyCap = Number.isFinite(d.agentPoolDailyCap) ? d.agentPoolDailyCap : AGENT_POOL_DAILY_CAP;
  let onIncident = typeof d.onIncident === 'function' ? d.onIncident : null;

  const selfRestartDir = path.join(dataDir, SELF_RESTART_DIR);
  const ledgerPath = path.join(selfRestartDir, LEDGER_FILE);
  const incidentsDir = path.join(selfRestartDir, INCIDENTS_DIR);

  // One read-modify-write at a time: two concurrent grants must not lose a row to a read/write
  // interleave. The chain is per-instance; the ledger file itself is the shared truth.
  let chain = Promise.resolve();

  function selfInstanceId() {
    if (typeof d.selfInstanceId === 'function') {
      try {
        return String(d.selfInstanceId() || '');
      } catch {
        return ''; // expected: an unminted identity reads as the empty id (fail closed)
      }
    }
    try {
      return String(require('./instance-identity-access').getCachedInstanceId() || '');
    } catch {
      return ''; // expected: a process with no identity store simply has no local machine id
    }
  }

  async function readLedger() {
    let raw;
    try {
      raw = await fs.promises.readFile(ledgerPath, 'utf8');
    } catch (err) {
      // REPORT: an absent or unreadable ledger is an empty one (never a throw, never a silent pass)
      if (err && err.code !== 'ENOENT') log('self-restart.ledger-read-failed', { error: errText(err) });
      return emptyLedger();
    }
    try {
      return normalizeLedger(JSON.parse(raw));
    } catch (err) {
      log('self-restart.ledger-parse-failed', { error: errText(err) });
      return emptyLedger();
    }
  }

  async function writeLedger(ledger) {
    await fs.promises.mkdir(selfRestartDir, { recursive: true });
    await writeFileAtomic(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
  }

  /** Serialise one mutating read-modify-write against the ledger. */
  function withLedger(fn) {
    const run = chain.then(async () => {
      const at = now();
      const ledger = pruneLedger(await readLedger(), at);
      return fn(ledger, at);
    });
    // A rejection must not poison every later call — a refused/`pool_*` verdict still resolves.
    chain = run.then(() => undefined, (err) => {
      log('self-restart.ledger-op-failed', { error: errText(err) });
    });
    return run;
  }

  /**
   * Grant (or refuse) a restart lease against THIS machine's ledger, in-process. Used by the
   * hub's own restarts AND by the `selfRestart.lease` op (which passes the caller's attested id).
   * Returns `{ verdict, at, machineId }`.
   */
  function localLease({ cause, restartId, machineId } = {}) {
    const mid = machineId === undefined ? selfInstanceId() : String(machineId || '');
    return withLedger((ledger, at) => {
      const verdict = restartVerdict(ledger, mid, at, spacingMs, poolDailyCap);
      if (verdict === 'granted') {
        ledger.restarts.push({
          machineId: mid,
          cause: String(cause || ''),
          grantedAt: at,
          restartId: restartId == null ? null : String(restartId),
        });
      }
      return writeLedger(ledger).then(() => ({ verdict, at, machineId: mid }));
    });
  }

  /**
   * Grant (or refuse) an agent lease against THIS machine's ledger, in-process. `cap` is the
   * pool-wide cap (AGENT_POOL_DAILY_CAP here; the no-hub local path passes AGENT_LOCAL_DAILY_CAP).
   * Returns `{ verdict, at, machineId }`.
   */
  function localAgentLease({ key, machineId, cap } = {}) {
    const mid = machineId === undefined ? selfInstanceId() : String(machineId || '');
    const dailyCap = Number.isFinite(cap) ? cap : agentPoolDailyCap;
    const k = String(key || '');
    return withLedger((ledger, at) => {
      const verdict = agentVerdict(ledger, mid, k, at, dailyCap, agentPerKeyMs);
      if (verdict === 'granted') {
        ledger.agents.push({ machineId: mid, key: k, grantedAt: at });
      }
      return writeLedger(ledger).then(() => ({ verdict, at, machineId: mid }));
    });
  }

  // ------------------------------------------------------------------ the ops

  async function runVantage(rawArgs, callCtx = {}) {
    // The subject is ALWAYS the link's attested machine id. Any `args.machine` (or any other
    // subject argument) is ignored outright — it is never read.
    const machineId = String(callCtx.machineInstanceId || '');
    if (!machineId) throw refused('machine_required', 'a vantage ask needs an authenticated link identity');
    const at = now();
    const started = Date.now();
    const row = await findRow(machineId);
    if (!row) {
      return { reached: false, code: 'machine_unknown', latencyMs: Date.now() - started, url: '', at, lastSeenAt: 0 };
    }
    const lastSeenAt = Number(row.lastSeenAt ?? row.last_seen_at ?? 0) || 0;
    const url = String(row.url || '');
    let probe;
    try {
      probe = await probeFn()(row, { timeoutMs: PROBE_TIMEOUT_MS });
    } catch (err) {
      // REPORT: a probe that throws is a named `reached:false`, never a failed op.
      log('self-restart.vantage-probe-failed', { error: errText(err) });
      return { reached: false, code: 'probe_failed', latencyMs: Date.now() - started, url, at, lastSeenAt };
    }
    const latencyMs = Date.now() - started;
    if (probe && probe.ok) {
      return { reached: true, code: '', latencyMs, url: String(probe.url || url), at, lastSeenAt };
    }
    return {
      reached: false,
      code: String((probe && probe.code) || 'machine_unreachable'),
      latencyMs,
      url: String((probe && probe.url) || url),
      at,
      lastSeenAt,
    };
  }

  /** The pool lease op. The caller's attested id is the subject; `args.machine` is ignored. */
  async function runLease(rawArgs = {}, callCtx = {}) {
    const machineId = String(callCtx.machineInstanceId || '');
    if (!machineId) throw refused('machine_required', 'a lease ask needs an authenticated link identity');
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
    const out = await localLease({ cause: args.cause, restartId: args.restartId, machineId });
    return { verdict: out.verdict, at: out.at, machineId: out.machineId };
  }

  /** The agent lease op. The caller's attested id is the subject; `args.machine` is ignored. */
  async function runAgentLease(rawArgs = {}, callCtx = {}) {
    const machineId = String(callCtx.machineInstanceId || '');
    if (!machineId) throw refused('machine_required', 'an agent lease ask needs an authenticated link identity');
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
    const out = await localAgentLease({ key: args.key, machineId });
    return { verdict: out.verdict, at: out.at, machineId: out.machineId };
  }

  /**
   * Store the incident (≤ 64 KiB) and hand it to the hub's launcher hook, then ack. The
   * subject machine is the link's attested id; the stored file is keyed by it, so a box's resend
   * REPLACES its own incident instead of piling up copies.
   */
  async function runIncident(rawArgs, callCtx = {}) {
    const machineId = String(callCtx.machineInstanceId || '');
    if (!machineId) throw refused('machine_required', 'an incident needs an authenticated link identity');
    if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
      throw refused('incident_invalid', 'an incident must be a JSON object');
    }
    if (byteLength(rawArgs) > INCIDENT_MAX_BYTES) {
      throw refused('incident_too_large', `incident exceeds ${INCIDENT_MAX_BYTES} bytes`);
    }
    const at = now();
    const key = String(rawArgs.key || '');
    const stored = { v: 1, machineId, key, receivedAt: at, incident: rawArgs };
    const file = path.join(incidentsDir, `${machineStem(machineId)}.json`);
    await fs.promises.mkdir(incidentsDir, { recursive: true });
    await writeFileAtomic(file, `${JSON.stringify(stored)}\n`);
    if (typeof onIncident === 'function') {
      try {
        onIncident(rawArgs, { machineId });
      } catch (err) {
        // REPORT: a launcher hook that throws is logged; the incident is already stored, so resume
        // still acks and the box stops resending.
        log('self-restart.incident-hook-failed', { error: errText(err), machineId });
      }
    }
    log('self-restart.incident-stored', { machineId, key, bytes: byteLength(rawArgs) });
    return { acked: true, at, machineId, key, path: file };
  }

  // The registry read the vantage op dials (lazy: a process with no db simply finds no row).
  async function findRow(machineId) {
    const rows = await listRows();
    return rows.find((row) => row && String(row.instanceId || row.instance_id || '') === machineId) || null;
  }

  async function listRows() {
    if (typeof d.listMachines === 'function') {
      try {
        return normalizeRows(await d.listMachines());
      } catch (err) {
        log('self-restart.machine-list-failed', { error: errText(err) });
        return [];
      }
    }
    try {
      const listed = require('./machine-registry').listMachines({ db: require('../db-owner-client') });
      return normalizeRows(listed);
    } catch (err) {
      log('self-restart.machine-list-failed', { error: errText(err) });
      return []; // expected: a process without the registry serves `machine_unknown`, never a throw
    }
  }

  function normalizeRows(listed) {
    if (Array.isArray(listed)) return listed;
    if (listed && Array.isArray(listed.machines)) return listed.machines;
    return [];
  }

  function probeFn() {
    if (typeof d.probe === 'function') return d.probe;
    return require('./machine-registry/parts/01-probe-agent')._probeMachineManifest;
  }

  return {
    ops: {
      [VANTAGE_OP]: { tier: 'none', machineScoped: true, run: runVantage },
      [LEASE_OP]: { tier: 'none', machineScoped: true, run: runLease },
      [INCIDENT_OP]: { tier: 'none', machineScoped: true, run: runIncident },
      [AGENT_LEASE_OP]: { tier: 'none', machineScoped: true, run: runAgentLease },
    },
    localLease,
    localAgentLease,
    setOnIncident(fn) {
      onIncident = typeof fn === 'function' ? fn : null;
    },
    snapshot() {
      return { enabled: true, ops: [...SELF_RESTART_OPS], ledgerPath, incidentsDir };
    },
    _paths: { dataDir, selfRestartDir, ledgerPath, incidentsDir },
  };
}

/** Register an EXISTING ops instance on a hub bridge (lib/hub-bridge.js). Returns the instance. */
function registerOpsOn(hubBridge, instance) {
  if (!hubBridge || typeof hubBridge.registerOp !== 'function') {
    throw new TypeError('registerOpsOn: hubBridge.registerOp must be a function');
  }
  if (!instance || !instance.ops || typeof instance.ops !== 'object') {
    throw new TypeError('registerOpsOn: an ops instance is required');
  }
  for (const [name, def] of Object.entries(instance.ops)) hubBridge.registerOp(name, def);
  return instance;
}

/**
 * Register a FRESH ops instance on a hub bridge. Kept for tests, which want an instance they own and
 * can throw away; production paths take the process singleton below instead.
 */
function registerSelfRestartOps(hubBridge, deps = {}) {
  return registerOpsOn(hubBridge, createSelfRestartOps(deps));
}

// ------------------------------------------------------------------ the process singleton
//
// There must be ONE ops instance per process. The op path
// (lib/hub-bridge-ops.js#registerHostOps) and this machine's in-process pair (server/init/06.js)
// must reach the SAME instance, because the instance owns the serialising write chain (`withLedger`)
// that stops two concurrent grants from losing a row to a read-modify-write interleave; sharing only
// the ledger FILE does not give that guarantee. Whichever of the two sites runs first creates it.
let sharedInstance = null;
let sharedDataDir = '';

/** The data dir a create/get call will really use: the explicit string, else lib/data-dir.js. */
function resolveDataDir(deps) {
  const explicit = deps && typeof deps.dataDir === 'string' ? deps.dataDir : '';
  return explicit || require('./data-dir').getDataDir();
}

/**
 * The ONE ops instance for this process. The first call creates it; every
 * later call returns the same object, so the four registered ops and the in-process
 * `localLease` / `localAgentLease` share one write chain. A later call naming a DIFFERENT data dir is
 * a programming error — silently swapping ledgers would let a second dir's grants escape the pool —
 * so it throws rather than quietly serving two ledgers. Tests start from a clean singleton with
 * `_resetSharedForTests()`.
 */
function getSharedSelfRestartOps(deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const dataDir = resolveDataDir(d);
  if (sharedInstance) {
    if (dataDir !== sharedDataDir) {
      throw new Error(
        `getSharedSelfRestartOps: already bound to ${JSON.stringify(sharedDataDir)}; `
        + `refusing to rebind to ${JSON.stringify(dataDir)} (one pool ledger per process)`,
      );
    }
    return sharedInstance;
  }
  sharedInstance = createSelfRestartOps(Object.assign({}, d, { dataDir }));
  sharedDataDir = dataDir;
  return sharedInstance;
}

/** Test-only: forget the process singleton so the next accessor call builds a fresh instance. */
function _resetSharedForTests() {
  sharedInstance = null;
  sharedDataDir = '';
}

/** Test-only: `{ dataDir }` for the current singleton, or null when nothing has built it yet. */
function _sharedSelfRestartOpsInfo() {
  return sharedInstance ? { dataDir: sharedDataDir } : null;
}

module.exports = {
  createSelfRestartOps,
  registerSelfRestartOps,
  registerOpsOn,
  getSharedSelfRestartOps,
  _resetSharedForTests,
  _sharedSelfRestartOpsInfo,
  SELF_RESTART_OPS,
  VANTAGE_OP,
  LEASE_OP,
  INCIDENT_OP,
  AGENT_LEASE_OP,
  POOL_SPACING_MS,
  POOL_DAILY_CAP,
  LEDGER_WINDOW_MS,
  AGENT_PER_KEY_MS,
  AGENT_POOL_DAILY_CAP,
  AGENT_LOCAL_DAILY_CAP,
  INCIDENT_MAX_BYTES,
  PROBE_TIMEOUT_MS,
  GRANT_VERDICTS,
  AGENT_GRANT_VERDICTS,
  machineStem,
};
