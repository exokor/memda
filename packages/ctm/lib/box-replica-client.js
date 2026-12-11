'use strict';

// The box-replica SCHEDULER, on the
// main thread. Its whole job is: decide WHETHER this box should replicate (the flag + "am I a pool
// member whose coordinator is not me"), resolve the coordinator target, spawn the worker thread that
// runs the pass (`workers/box-replica-worker.js`), and read the outcomes it posts.
//
// WHY OFF THE MAIN THREAD. The pass is native SQLite work (an online-backup copy + a full page hash)
// plus dial I/O; `lib/hosted-sync-worker.js` — where the brief first looked for the cadence — runs on
// the MAIN thread (`setInterval(tick, …)`), so scheduling the pass there would block the event loop on
// every tick. The online DB backup already solved this exact shape the same way
// (`workers/online-backup-worker.js` + `lib/online-backup-worker-client.js`); this mirrors it. The file
// is scanned by `bin/main-thread-lint.js` (all of `lib/`), so it does NO sync fs and NOTHING heavier
// than a `new Worker(...)` — and it names no function `spawn(` (the lint's process-launch regex).
//
// THE GATE. `MEMDA_BOX_DB_REPLICA !== '0'` (via lib/box-replica-source.js, which reads
// it through lib/env-flags.js) AND this box is a configured pool member whose assignment names a
// coordinator that is not itself. `evaluateBoxReplicaGate` is PURE over injected readers, so the gate's
// four off-cases (flag off / no population / no coordinator / self is the coordinator) are unit-tested
// without a pool, a DB or a thread.
//
// WHAT IT RECORDS. One bounded, in-process ring of the last `MAX_OUTCOMES` pass outcomes, read back with
// `lastOutcomes()` for the status read surface. It does NOT write `lib/replication-outcomes.js`: that module's
// `record()` takes a `path` off a CLOSED vocabulary (`legacy-round` / `native-upload` / `native-feed` /
// `legacy-skip`) and widening a closed set is exactly what it documents against — so a replica pass is
// LOGGED here (one line per pass) and kept in `lastOutcomes()`, never forced into a ring it does not fit.
// A failed/refused pass also carries `state: { outcome, error_code }` — the coordinator ledger's own
// spelling — because a fault between the replica calls is never sent to the coordinator: the pass line
// and the ring entry are its only record (there is no route that writes the coordinator's ledger row).
//
// A SKIPPED PASS (`no_lan_path`, `relay_policy_refused`). The transport dials the coordinator's LAN path
// only (lib/box-replica-transport.js `replicaDialCandidates`): a box off the LAN, or on a one-way route,
// has no candidate left and the transport refuses the op with the named `no_lan_path` code. Its dial may
// also be refused BEFORE it sends by the relay byte budget (`relay_policy_refused`; see
// lib/peer-relay-count.js `admitRelayDial`) — terminal, never retried, and a skip for the same reason.
// Neither is a failure to report every ten minutes — each pass is recorded as outcome `skipped` (reason
// `no_lan_path` / `relay_policy_refused`), and the client logs ONE `[box-replica] pass skipped
// reason=<reason> coordinator=<id>` line when it STARTS skipping and ONE `[box-replica] lan path back` /
// `[box-replica] relay policy cleared` when a pass runs again, never a line per pass. The flag
// (`MEMDA_BOX_DB_REPLICA`, lib/box-replica-source.js) is unchanged: `0` still turns the whole scheduler
// off, skipping included.
//
// WHY THE GATE IS RE-EVALUATED PER PASS. `evaluateBoxReplicaGate` runs ONCE, on the boot path, so a
// switch thrown at RUNTIME — the persisted pause (`lib/box-replica-pause.js`, written by the
// `/api/box-replica/pause` route with no CTM restart) or the env flag — could never stop a pass loop that
// was already running: the loop kept snapshotting and pushing pages until the next restart. So the client
// re-evaluates the SAME predicate before EVERY pass (on each `need_target`) and hands the worker a
// verdict (`{run, reason}`) with the fresh target; a `run: false` verdict makes the round a SKIP (no
// transport, no byte on the wire) recorded in the ring as `skipped` with the reason `paused` (the pause
// file) or `flag_off` (the env flag), logged ONCE on entry (`[box-replica] passes paused reason=<…>`) and
// ONCE on exit (`[box-replica] passes resumed`). A fresh verdict is asked for before every round —
// including the first round of a RESPAWNED worker — so neither a pause nor a resume needs a restart.
//
// WHY A BYTE BUDGET. The same loop can be mis-sized (a first copy of a multi-GB file every ten minutes)
// or thrash, and the LAN-only transport is the only thing between it and the coordinator. The client
// therefore keeps a rolling 60-minute window of the bytes its passes REPORTED (`bytesSent`) and skips the
// NEXT pass (`skipped`, reason `byte_budget`, `MEMDA_BOX_DB_REPLICA_MAX_BYTES_PER_HOUR`, default 2 GiB)
// once the window is at or over the budget. The check happens BETWEEN passes only — a pass under way is
// never aborted, because a half-pass leaves the box staging file behind and re-sends everything.
//
// WHY A SELF-TARGET GUARD. A replica pass must never push this box's database back to itself. Two
// configurations do exactly that, and both are silent: the resolved coordinator ROW is this box's own
// row (a stale roster, a clone), or the candidate list it offers points at this box's OWN relay/alias
// origin (`lib/peer-identity.js` `ownRelayOrigins`) — an origin the LAN-only filter cannot recognise,
// because it classifies against the COORDINATOR row's domains, not ours. The client therefore reads its
// own identity and origins on the main thread each round, drops every candidate that IS one of its own
// origins before handing the target over, and refuses the round (`skipped`, reason `self_target`, same
// once-per-episode entry/exit lines as `no_lan_path`) when the row is this box or when nothing but our
// own origins is left. `lib/box-replica-transport.js` `replicaDialCandidates` applies the same rule as
// its own `selfOrigins` option, so a hand-built target cannot bypass it either.

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { workerOptions } = require('@memda/shared/worker-heap-options');
const { applicationDialCandidates } = require('./member-dial-candidates');

const { replicaPassEnabled, REPLICA_DBS, PASS_INTERVAL_MS } = require('./box-replica-source');

// The in-process outcome ring's bound (mirrors lib/replication-outcomes.js's RING_SIZE spirit: a recent
// window, never a durable ledger).
const MAX_OUTCOMES = 50;

// The one named reason a pass SKIPS instead of running: the transport found no LAN dial candidate
// (lib/box-replica-transport.js `replicaDialCandidates`) and refuses to send pages over a relay. The
// worker reports it as `errorCode` on the pass message; the ring spells the outcome `skipped` with this
// reason, and the entry/exit log lines below name it.
const SKIP_REASON_NO_LAN_PATH = 'no_lan_path';

// The two RUNTIME gate reasons (`evaluateBoxReplicaGate`'s boot reasons are `flag_off`/`no_population`/
// `…`): `paused` is the persisted pause (lib/box-replica-pause.js), `flag_off` the env flag. Both stop
// the pass loop between rounds, exactly as a boot-time `flag_off` refuses to start it.
const SKIP_REASON_PAUSED = 'paused';
const SKIP_REASON_FLAG_OFF = 'flag_off';
// The budget reason (see the header): the rolling hour's bytes are at or over the configured budget.
const SKIP_REASON_BYTE_BUDGET = 'byte_budget';
// The SELF-TARGET reason: the resolved target IS this box (its row is ours), or every candidate left is
// one of this box's OWN relay/alias origins. A replica pass must never push this box's database back to
// itself — and never through the metered relay — so the round is refused before it starts, exactly like
// `no_lan_path` (same ring spelling, same once-per-episode lines).
const SKIP_REASON_SELF_TARGET = 'self_target';
// The RELAY-POLICY reason: the transport's dial was refused BEFORE it sent by the relay byte budget
// (lib/box-replica-transport.js rethrows `relay_policy_refused` at once; lib/peer-relay-count.js
// `admitRelayDial` names the feature/reason). A terminal refusal, not a flaky dial: no byte left the box
// and a re-dial would just re-ask the same policy. Recorded as the non-error `skipped` outcome, with the
// same once-per-episode entry/exit lines as `no_lan_path`/`self_target`. The literal EQUALS the transport
// error code the worker reports as `errorCode`, so `_skipReasonOf` matches it by name.
const SKIP_REASON_RELAY_POLICY = 'relay_policy_refused';

// The rolling window the byte budget is measured over: one hour, as the flag's name says.
const BYTE_BUDGET_WINDOW_MS = 60 * 60 * 1000;

// A worker that dies (an OOM reports as exit code 1) must come back. Respawn after a bounded exponential
// backoff: one minute, doubling per consecutive fault, never longer than one pass interval (so recovery
// is at worst one normal cadence late) and never a tight loop.
const RESPAWN_BASE_MS = 60 * 1000;
const RESPAWN_CAP_MS = PASS_INTERVAL_MS;

/**
 * The pause module's CACHED state, or "not paused" when the module is not in this tree. The cache is a
 * synchronous, filesystem-free read (lib/box-replica-pause.js refreshes it asynchronously), which is what
 * makes it usable on the main thread here.
 */
function _pauseState() {
  try {
    const state = require('./box-replica-pause').replicaPauseState();
    return state && typeof state === 'object' ? state : { paused: false, reason: '', at: 0 };
  } catch {
    return { paused: false, reason: '', at: 0 }; // expected: no pause module in this tree ⇒ nothing is paused
  }
}

/**
 * The DEFAULT per-pass gate: the SAME predicate the boot gate uses
 * (lib/box-replica-source.js `replicaPassEnabled` = the env flag AND not paused), evaluated before EVERY
 * pass instead of once at boot. The pause wins the reason (it is the runtime switch an owner throws).
 * A reader that throws fails CLOSED, like `evaluateBoxReplicaGate`.
 *
 * @returns {{run:boolean, reason:string}}
 */
function _defaultPassGate() {
  if (_pauseState().paused === true) return { run: false, reason: SKIP_REASON_PAUSED };
  try {
    if (require('./box-replica-source').replicaPassEnabled() !== true) return { run: false, reason: SKIP_REASON_FLAG_OFF };
  } catch {
    return { run: false, reason: SKIP_REASON_FLAG_OFF }; // expected: an unreadable gate is "do not run" (evaluateBoxReplicaGate's own polarity)
  }
  return { run: true, reason: 'ok' };
}

/** The default byte budget: `MEMDA_BOX_DB_REPLICA_MAX_BYTES_PER_HOUR` through lib/env-flags.js; <= 0 = no cap. */
function _defaultByteBudget() {
  try { return Number(require('./env-flags').boxReplicaMaxBytesPerHour()) || 0; }
  catch { return 0; } // expected: no flag module in this tree ⇒ no cap
}

/**
 * This box's own instance id, for the self-target guard. `getInstanceIdentity` is MEMOIZED (one
 * derivation per process) and is the SAME identity `lib/pool-uplink.js` announces and the coordinator's
 * roster keyed this box by, so "the target row is me" is decided on the id the pool already agrees on.
 */
function _defaultSelfId() {
  try { return String((require('./instance-identity-access').getInstanceIdentity({ required: false }) || {}).instanceId || ''); }
  catch { return ''; } // expected: no identity (or no db) ⇒ no self-target comparison, never a throw
}

/**
 * This box's own advertised relay/alias origins (`lib/peer-identity.js` `ownRelayOrigins`, a sync cached
 * read — the same accessor lib/pool-origin-admission.js uses). A candidate that IS one of these is this
 * box, reached the long way round.
 */
function _defaultSelfOrigins() {
  try {
    const origins = require('./peer-identity').ownRelayOrigins();
    return Array.isArray(origins) ? origins.filter((origin) => typeof origin === 'string' && origin) : [];
  } catch {
    return []; // expected: an unreadable accessor names no own origin — never a throw on the pass path
  }
}

/** One url's `scheme://host[:port]` origin, lowercased — the normalization the transport filter uses. */
function _originOf(value) {
  try {
    const parsed = new URL(String(value == null ? '' : value).trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return `${parsed.protocol}//${parsed.host}`.toLowerCase();
  } catch {
    return ''; // expected: a malformed url names no origin
  }
}

/**
 * Whether `target` IS this box: the resolved coordinator ROW is this box's own row, or every one of its
 * remaining candidates is one of this box's own relay/alias origins. Decided on the main thread, before
 * the round, so the worker never even builds a transport for it.
 *
 * @param {object|null} target the resolved target (`resolveReplicaTarget` shape; `row` is the coordinator row)
 * @param {{id:string, origins:string[]}} own this box's identity
 */
function _isSelfTarget(target, own) {
  const row = target && target.row && typeof target.row === 'object' ? target.row : null;
  const rowId = row ? String(row.instanceId || '') : '';
  if (own.id && rowId && rowId === own.id) return true;
  const candidates = target && Array.isArray(target.candidates) ? target.candidates : [];
  if (!candidates.length || !own.origins.length) return false;
  const ownSet = new Set(own.origins.map(_originOf).filter(Boolean));
  if (!ownSet.size) return false;
  return candidates.every((candidate) => {
    const origin = _originOf(candidate && candidate.url);
    return !!origin && ownSet.has(origin);
  });
}

/**
 * The skip reason a pass message carries, or '' when the pass really ran. A transport-level skip arrives
 * as `errorCode: no_lan_path` (lib/box-replica-transport.js); a GATE/budget skip arrives as `reason`,
 * posted by the worker for the round the client's verdict refused.
 */
function _skipReasonOf(message) {
  const reason = String((message && message.reason) || '');
  if (reason) return reason;
  const errorCode = String((message && message.errorCode) || '');
  // The two transport-level skips arrive as `errorCode` (lib/box-replica-transport.js): a LAN-only walk
  // that ran out of candidates, or a relay-policy refusal that never sent. Both are terminal, non-fatal
  // states the ring records as `skipped`, never a failure.
  if (errorCode === SKIP_REASON_NO_LAN_PATH || errorCode === SKIP_REASON_RELAY_POLICY) return errorCode;
  return '';
}

/** The ONE log line a skip episode opens with (the reason decides its wording). */
function _skipEntryLine(reason, coordinatorId) {
  if (reason === SKIP_REASON_NO_LAN_PATH || reason === SKIP_REASON_SELF_TARGET || reason === SKIP_REASON_RELAY_POLICY) {
    return `[box-replica] pass skipped reason=${reason} coordinator=${coordinatorId}`;
  }
  return `[box-replica] passes paused reason=${reason}`;
}

/** The ONE log line a skip episode closes with (the reason it ended on decides its wording). */
function _skipExitLine(reason) {
  if (reason === SKIP_REASON_NO_LAN_PATH) return '[box-replica] lan path back';
  if (reason === SKIP_REASON_SELF_TARGET) return '[box-replica] self target cleared';
  if (reason === SKIP_REASON_RELAY_POLICY) return '[box-replica] relay policy cleared';
  return '[box-replica] passes resumed';
}

/**
 * The gate, pure over injected readers. Returns `{ run, reason, coordinatorId?, selfId? }`. Every reader
 * is optional and a missing/throwing one fails CLOSED (`run: false`) — a scheduler that cannot prove it
 * should run does not run.
 *
 * @param {object} [deps]
 * @param {() => boolean} [deps.enabled]  the flag reader (default lib/box-replica-source.js replicaPassEnabled)
 * @param {() => object}  [deps.configuration] the population view (`{configured, assignment:{coordinatorIds}}`)
 * @param {() => string}  [deps.selfId]   this box's instance id
 */
function evaluateBoxReplicaGate({ enabled = replicaPassEnabled, configuration = null, selfId = null } = {}) {
  try {
    if (typeof enabled !== 'function' || enabled() !== true) return { run: false, reason: 'flag_off' };
    const view = typeof configuration === 'function' ? configuration() : null;
    if (!view || view.configured !== true || !view.assignment) return { run: false, reason: 'no_population' };
    const ids = Array.isArray(view.assignment.coordinatorIds) ? view.assignment.coordinatorIds : [];
    const coordinatorId = String(ids[0] || '');
    if (!coordinatorId) return { run: false, reason: 'no_coordinator' };
    const self = typeof selfId === 'function' ? String(selfId() || '') : '';
    if (!self) return { run: false, reason: 'no_self_id' };
    if (coordinatorId === self) return { run: false, reason: 'self_is_coordinator' };
    return { run: true, reason: 'ok', coordinatorId, selfId: self };
  } catch {
    return { run: false, reason: 'gate_error' }; // expected: an unreadable gate is "do not run"
  }
}

/**
 * The dial target for the coordinator, or null. Pure over injected readers; the candidate list comes
 * from the SAME helper the pool uplink's plan uses (`lib/member-dial-candidates.js`
 * `applicationDialCandidates(row, { bootstrap: true, keepRelayWhenPinned: true })`), so the replica pass
 * resolves the identical coordinator addresses the uplink would — LAN pinned first, then the relay/alias.
 * The walk itself is LAN-only: `lib/box-replica-transport.js` filters this list through
 * `replicaDialCandidates`, so the relay/alias legs are never dialled (a pass is GBs; see that module's
 * header). The box no longer resolves the list ONCE at boot; the worker asks for a fresh target every
 * round, so a coordinator that was unreachable/demoted at boot heals. `peerId` is THIS box's id — the
 * signed keyid and `x-ctm-sync-peer` value (lib/pool-uplink.js
 * `_announce`); `boxUuid` rides along so the pass body never has to read this box's own db.
 *
 * @param {object} [deps]
 * @param {() => object} [deps.configuration] the population view
 * @param {(id:string) => object|null} [deps.coordinatorRow] the coordinator's machine registry row
 * @param {() => string} [deps.token] the pool bearer token
 * @param {() => string} [deps.selfId] this box's instance id
 * @param {() => string} [deps.boxUuid] this box's own uuid (lib/machine-self.js `getBoxUuid`)
 * @returns {{url:string, candidates:Array<{kind:string,url:string}>, row:object, token:string, peerId:string, boxUuid:string, instanceId:string}|null}
 */
function resolveReplicaTarget({ configuration = null, coordinatorRow = null, token = null, selfId = null, boxUuid = null } = {}) {
  try {
    const view = typeof configuration === 'function' ? configuration() : null;
    if (!view || view.configured !== true || !view.assignment) return null;
    const ids = Array.isArray(view.assignment.coordinatorIds) ? view.assignment.coordinatorIds : [];
    const coordinatorId = String(ids[0] || '');
    if (!coordinatorId) return null;
    const peerId = typeof selfId === 'function' ? String(selfId() || '') : '';
    if (!peerId || coordinatorId === peerId) return null;
    const row = typeof coordinatorRow === 'function' ? coordinatorRow(coordinatorId) : null;
    if (!row) return null;
    const candidates = applicationDialCandidates(row, { bootstrap: true, keepRelayWhenPinned: true })
      .map((candidate) => ({ kind: String(candidate.kind || 'row'), url: String(candidate.url || '') }))
      .filter((candidate) => candidate.url);
    const bearer = typeof token === 'function' ? String(token() || '') : '';
    if (!candidates.length || !bearer) return null;
    return {
      url: candidates[0].url,
      candidates,
      // The coordinator row is the certificate pin the pinned dial is verified against; it is plain
      // JSON (a registry row), so it structured-clones across the worker boundary unchanged.
      row,
      token: bearer,
      peerId,
      boxUuid: typeof boxUuid === 'function' ? String(boxUuid() || '') : '',
      instanceId: peerId,
    };
  } catch {
    return null; // expected: an unresolvable target means "do not dial", never a throw
  }
}

/**
 * The BOOT adapter: read the gate/target readers off the boot state `S` and start the scheduler, keeping
 * the handle on `S.boxReplica` so shutdown can stop it (mirrors `S.poolUplink`). Called from
 * `server/init/13.js` after `S._machinePoolReady` settles — the moment the population assignment and the
 * machine pool are loaded — so the gate is evaluated against a real assignment. Never throws.
 *
 * @param {object} S the boot state (`populationConfiguration`, `populationSelfInstanceId`, `machineRegistry`, `dbModule`)
 * @returns {{started:boolean, reason:string, stop:Function, lastOutcomes:Function, status:Function}}
 */
function startBoxReplicaFromBoot(S) {
  const readers = {
    configuration: () => S.populationConfiguration.currentPopulationConfiguration(),
    selfId: () => S.populationSelfInstanceId(),
    coordinatorRow: (id) => {
      try {
        const rows = (S.machineRegistry.listMachines({ db: S.dbModule }) || {}).machines || [];
        return rows.find((row) => row && String(row.instanceId) === id) || null;
      } catch {
        return null; // expected: an unreadable registry resolves no coordinator row (fail closed)
      }
    },
    token: () => {
      try { return require('./machine-pool').getMachinePool().token(); } catch { return ''; }
    },
    // This box's own uuid, read from the in-memory machine-self cache on the MAIN thread and
    // carried to the worker as plain data (the worker has no loaded machine-self cache).
    boxUuid: () => {
      try { return require('./machine-self').getBoxUuid(); } catch { return ''; }
    },
    // This box's OWN relay/alias origins (`lib/peer-identity.js` `ownRelayOrigins` — the same sync
    // cached read lib/pool-origin-admission.js installs into the network guard). The self-target guard
    // needs them on the main thread; the worker gets only the filtered candidate list.
    selfOrigins: () => {
      try { return require('./peer-identity').ownRelayOrigins(); } catch { return []; }
    },
  };
  const handle = startBoxReplica({
    dataDir: require('./data-dir').getDataDir(),
    gate: () => evaluateBoxReplicaGate({ configuration: readers.configuration, selfId: readers.selfId }),
    getTarget: () => resolveReplicaTarget(readers),
    selfId: readers.selfId,
    selfOrigins: readers.selfOrigins,
  });
  S.boxReplica = handle;
  return handle;
}

/** A not-started handle, so every return path of `startBoxReplica` has the same shape. */
function _stoppedHandle(reason, outcomes) {
  return {
    started: false,
    reason,
    stop() {},
    lastOutcomes() { return outcomes.slice(); },
    status() { return { started: false, reason, outcomes: outcomes.length }; },
  };
}

/**
 * Spawn the box-replica worker thread, gated and target-resolved on the MAIN thread.
 *
 * The worker OWNS the cadence (one round immediately, then one per interval) and asks this client for a
 * FRESH target before every round (`{type:'need_target'}` → `{type:'target', target}`): the row, the
 * candidate list and the pool token are re-read from the registry/pool on the MAIN thread each round, so a
 * coordinator unreachable at boot heals without a restart. The worker DIALS through the pinned
 * peer transport itself — nothing heavier than `new Worker(...)` runs here.
 *
 * @param {object} options
 * @param {string} options.dataDir      the CTM data dir the worker snapshots from
 * @param {() => {run:boolean, reason:string}} [options.gate] the BOOT gate (default: none → not started)
 * @param {() => {run:boolean, reason:string}} [options.passGate] the PER-PASS gate this client evaluates
 *   before every round (default `_defaultPassGate`: the runtime pause, then the env flag). Its verdict
 *   rides back with the fresh target; `run: false` turns the round into a `skipped` pass.
 * @param {() => object|null} [options.getTarget] the coordinator target (re-read per round)
 * @param {string[]} [options.dbs]      the db names (default REPLICA_DBS)
 * @param {number} [options.intervalMs] the pass interval (default PASS_INTERVAL_MS)
 * @param {number|null} [options.byteBudgetBytes] the rolling-hour byte budget (default
 *   `MEMDA_BOX_DB_REPLICA_MAX_BYTES_PER_HOUR` through lib/env-flags.js; <= 0 = no cap)
 * @param {() => string} [options.selfId] this box's own instance id (default lib/instance-identity-access.js)
 *   — compared with the resolved coordinator row's `instanceId` for the self-target guard
 * @param {() => string[]} [options.selfOrigins] this box's own relay/alias origins (default
 *   lib/peer-identity.js `ownRelayOrigins`) — a candidate whose origin is one of them is never dialled
 * @param {Function} [options.nowMs]    the clock the byte window is measured against (test seam)
 * @param {Function} [options.WorkerClass] the Worker constructor (test seam)
 * @param {string} [options.workerPath] the worker script (test seam)
 * @param {Function} [options.setTimeoutFn] the respawn timer (test seam; default `setTimeout`)
 * @param {Function} [options.clearTimeoutFn] the respawn cancel (test seam; default `clearTimeout`)
 * @param {Function} [options.log]      the log sink (default console.warn)
 * @returns {{started:boolean, reason:string, stop:Function, lastOutcomes:Function, status:Function}}
 */
function startBoxReplica({
  dataDir,
  gate = null,
  passGate = null,
  getTarget = null,
  dbs = REPLICA_DBS,
  intervalMs = PASS_INTERVAL_MS,
  byteBudgetBytes = null,
  selfId = null,
  selfOrigins = null,
  nowMs = Date.now,
  WorkerClass = Worker,
  workerPath = path.join(__dirname, '..', 'workers', 'box-replica-worker.js'),
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  log = console.warn,
} = {}) {
  const outcomes = [];
  const record = (entry) => {
    outcomes.push(entry);
    while (outcomes.length > MAX_OUTCOMES) outcomes.shift();
  };
  const readTarget = () => {
    try { return typeof getTarget === 'function' ? getTarget() : null; } catch { return null; } // expected: an unreadable target is "do not dial this round", never a throw
  };

  // 1. The gate (flag + pool membership). A not-started verdict is normal and silent-but-logged.
  const verdict = typeof gate === 'function' ? gate() : { run: false, reason: 'no_gate' };
  if (!verdict || verdict.run !== true) {
    const reason = (verdict && verdict.reason) || 'no_gate';
    try { log(`[box-replica] not started: ${reason}`); } catch { /* expected: a log fault never blocks boot */ }
    return _stoppedHandle(reason, outcomes);
  }

  // 2. The dial target. A configured member whose coordinator row/url/token cannot be read is a
  //    not-started pass, never a crash on the boot path.
  const target = readTarget();
  if (!target || !target.url) {
    try { log('[box-replica] not started: no_target'); } catch { /* expected: a log fault never blocks boot */ }
    return _stoppedHandle('no_target', outcomes);
  }

  let stopping = false;
  let worker = null;
  let respawnTimer = null;
  let respawnAttempt = 0;
  // The skip episode in force: the reason of the current run of skipped passes, '' while passes run.
  // The entry/exit lines are logged on a CHANGE of this value (see `logSkipChange`), never once per pass,
  // so a state that does not change costs one line however long it lasts.
  let skipping = '';
  // The coordinator this box replicates to, for the skip line. The gate's verdict carries it (the same
  // id `resolveReplicaTarget` dials); the target is the fallback for a hand-injected gate.
  const coordinatorId = String(
    (verdict && verdict.coordinatorId) || (target && (target.instanceId || target.peerId)) || '',
  );
  // The byte budget this loop enforces, and the rolling hour it is measured over: one `{at, bytes}` row
  // per pass message that reported bytes. The window is pruned on every read, so a rolling hour needs no
  // timer of its own, and a skipped pass (0 bytes) never feeds it.
  const byteBudget = byteBudgetBytes === null || byteBudgetBytes === undefined ? _defaultByteBudget() : Number(byteBudgetBytes) || 0;
  const byteWindow = [];
  const clock = () => {
    try { return Number(nowMs()) || Date.now(); } catch { return Date.now(); } // expected: a throwing injected clock degrades to the wall clock
  };
  const windowBytes = () => {
    const cutoff = clock() - BYTE_BUDGET_WINDOW_MS;
    while (byteWindow.length && byteWindow[0].at < cutoff) byteWindow.shift();
    let total = 0;
    for (const row of byteWindow) total += row.bytes;
    return total;
  };
  const noteBytes = (message) => {
    const bytes = Number(message && message.bytesSent);
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    const at = Number(message && message.at);
    byteWindow.push({ at: Number.isFinite(at) && at > 0 ? at : clock(), bytes });
  };

  // THIS box's identity, re-read on every round (a freshly minted identity or a newly advertised origin
  // must apply to the next pass, not the next restart). A throwing reader names nothing, so it can never
  // by itself refuse a pass — the self-target test is a positive comparison, never a fail-closed one.
  const ownIdentity = () => {
    let id = '';
    try { id = typeof selfId === 'function' ? String(selfId() || '') : _defaultSelfId(); }
    catch { id = ''; } // expected: an unreadable identity comparison cannot prove a self target
    let origins = [];
    try {
      const value = typeof selfOrigins === 'function' ? selfOrigins() : _defaultSelfOrigins();
      origins = Array.isArray(value) ? value.filter((origin) => typeof origin === 'string' && origin) : [];
    } catch {
      origins = []; // expected: an unreadable origin list drops nothing by itself
    }
    return { id, origins };
  };

  /**
   * The verdict for the NEXT pass: the runtime gate first, then the self-target guard, then the byte
   * budget. Evaluated on EVERY `need_target`, i.e. before every pass, so a pause/resume, a re-pointed
   * target or an exhausted budget takes effect at the next round instead of at the next RESTART. A pass
   * under way is never aborted: every reader here is consulted between passes, never from inside one.
   *
   * @param {object|null} target the target the worker will dial this round (`_plainTarget` shape)
   */
  const nextPassVerdict = (target) => {
    let gateVerdict = null;
    try {
      gateVerdict = typeof passGate === 'function' ? passGate() : _defaultPassGate();
    } catch {
      gateVerdict = null; // expected: an unreadable per-pass gate is "do not run" (fail closed, as the boot gate does)
    }
    if (!gateVerdict || typeof gateVerdict !== 'object' || gateVerdict.run !== true) {
      return { run: false, reason: String((gateVerdict && gateVerdict.reason) || '') || SKIP_REASON_FLAG_OFF };
    }
    if (_isSelfTarget(target, ownIdentity())) return { run: false, reason: SKIP_REASON_SELF_TARGET };
    if (byteBudget > 0 && windowBytes() >= byteBudget) return { run: false, reason: SKIP_REASON_BYTE_BUDGET };
    return { run: true, reason: 'ok' };
  };

  /**
   * The ONE skip log line per episode bound (see `skipping`): an ENTRY line when a skip episode starts,
   * an EXIT line only when passes run again — a change of reason with no pass in between opens the new
   * episode without claiming a path came back that never ran.
   */
  const logSkipChange = (previous, next) => {
    if (previous === next) return;
    try {
      if (next) log(_skipEntryLine(next, coordinatorId));
      else if (previous) log(_skipExitLine(previous));
    } catch { /* expected: the outcome is already in the ring; a log sink fault costs only the console line */ }
  };

  // Wire ONE worker's handlers. Called for the initial worker AND for every respawn, so a dead worker's
  // replacement reports pass/need_target/error the same way.
  const wire = (w) => {
    // A long-lived periodic worker must never be the reason the process cannot exit: `unref()` means the
    // thread stops keeping the event loop alive. `stop()` still terminates it explicitly. The WORKER's
    // own interval is NOT unref'd: an unref'd interval let the thread's event loop drain and exit code 0
    // after round 1 — invisible, because this exit handler only logged non-zero codes.
    if (typeof w.unref === 'function') {
      try { w.unref(); } catch { /* expected: an unref fault costs nothing — stop() still terminates */ }
    }
    w.on('message', (message) => {
      if (!message || typeof message !== 'object') return;
      // The worker is alive and reporting ⇒ a later fault restarts the backoff at its base.
      respawnAttempt = 0;
      if (message.type === 'pass') {
        // Every pass feeds the budget window, skipped or not (a skip reports 0 bytes, so it adds nothing).
        noteBytes(message);
        // A SKIPPED pass is not a failure: either the transport found no LAN path (zero bytes left the
        // box rather than falling through to a relay) or this client's own verdict for the round was
        // `run: false` (a runtime pause, the flag, or the byte budget). The ring spells the outcome
        // `skipped` and names the reason, so a status read never counts it as an error.
        const reason = _skipReasonOf(message);
        record({
          dbName: message.dbName, outcome: reason ? 'skipped' : message.outcome, pagesSent: message.pagesSent,
          bytesSent: message.bytesSent, snapshotSha: message.snapshotSha, errorCode: message.errorCode,
          errorCause: message.errorCause, errorOrigin: message.errorOrigin, at: message.at,
          ...(reason ? { reason } : {}),
          // A failed/refused pass carries `state` (the outcome + error code in the coordinator ledger's own
          // spelling). The box has no route that writes the coordinator's `box_db_replica_state` row for a
          // fault between the replica calls, so the pass line below plus this ring entry ARE the record.
          state: message.state || null,
        });
        if (reason) {
          // ONE entry line per skip episode — a pass line every ten minutes for a state that does not
          // change is exactly the noise this replaces. Its exit line closes the episode when passes run
          // again; a CHANGE of reason (say `no_lan_path` → `paused`) opens the new one on its own.
          const previous = skipping;
          skipping = reason;
          logSkipChange(previous, reason);
          return;
        }
        const previous = skipping;
        skipping = '';
        logSkipChange(previous, '');
        const code = message.errorCode ? ` code=${message.errorCode}` : '';
        const cause = message.errorCause ? ` cause=${message.errorCause}` : '';
        const origin = message.errorOrigin ? ` origin=${message.errorOrigin}` : '';
        try { log(`[box-replica] ${message.dbName}: ${message.outcome} pages=${message.pagesSent} bytes=${message.bytesSent}${code}${cause}${origin}`); } catch { /* expected: the pass outcome is already in the ring; a log sink fault costs only the console line */ }
        return;
      }
      if (message.type === 'need_target') {
        // Before EVERY pass: re-resolve the target on the MAIN thread (row + candidates + token), drop
        // any candidate that IS this box's own relay origin, AND re-evaluate the pass gate, so the round
        // the worker is about to run is refused (`run: false`) the moment the owner pauses the replica,
        // the target turns out to be this box, or the budget is spent — no restart, no mid-pass abort.
        // The reply is ALWAYS posted (with a `null` target when the re-resolution failed, which leaves
        // the worker's last target in place) because the worker waits for this verdict.
        const own = ownIdentity();
        const raw = readTarget();
        // The VERDICT is decided on the RAW list (a target whose every candidate is one of our own
        // origins is a self target, not an empty one), while the target POSTED has our origins dropped.
        const next = nextPassVerdict(raw);
        let fresh = null;
        try { fresh = _plainTarget(raw, own.origins); } catch { fresh = null; }
        try { w.postMessage({ type: 'target', target: fresh, verdict: next }); } catch { /* expected: a post to a terminated worker is dropped — the loop is ending */ }
        return;
      }
      if (message.type === 'error') {
        try { log(`[box-replica] worker error: ${message.message}`); } catch { /* expected: a log sink fault on a worker error report is not itself a fault */ }
      }
    });
    w.on('error', (error) => {
      try { log(`[box-replica] worker fault: ${(error && error.message) || error}`); } catch { /* expected: a log sink fault on a worker fault report costs only the console line */ }
    });
    w.on('exit', (code) => {
      // A code-0 exit while NOT stopping is an invisible stop — log it, do not swallow it. A faulted
      // worker (an OOM reports as code 1) must also come BACK, so schedule a bounded respawn.
      if (stopping) return;
      try { log(`[box-replica] worker exited with code ${code}`); } catch { /* expected: a log sink fault on the worker exit line costs only the console line */ }
      scheduleRespawn();
    });
  };

  // A dead worker is restarted, never left down for the rest of the process. The delay doubles per
  // consecutive fault (reset once the worker reports again) and is capped, so it is at worst one pass
  // interval late — never a tight loop. `stop()` cancels a pending timer AND the callback re-checks
  // `stopping`, so a timer that fires after stop() is inert.
  function scheduleRespawn() {
    if (stopping || respawnTimer) return;
    const delay = Math.min(RESPAWN_BASE_MS * (2 ** respawnAttempt), RESPAWN_CAP_MS);
    respawnAttempt += 1;
    try { log(`[box-replica] worker respawn in ${delay}ms`); } catch { /* expected: a log sink fault costs only the console line */ }
    respawnTimer = setTimeoutFn(() => {
      respawnTimer = null;
      if (stopping) return;
      try {
        worker = spawnWorker();
      } catch (error) {
        try { log(`[box-replica] worker respawn failed: ${(error && error.message) || error}`); } catch { /* expected: the failure is already reported */ }
      }
    }, delay);
    if (respawnTimer && typeof respawnTimer.unref === 'function') {
      try { respawnTimer.unref(); } catch { /* expected: an unref fault costs nothing — stop() still clears it */ }
    }
  }

  // 3. Spawn. workerData is structured-cloned, so ONLY plain data crosses (strings, the db-name list,
  //    and the target — its `row` is a plain JSON registry row); the worker builds its own pinned
  //    transport and reads its own signing key from `dataDir`.
  function spawnWorker() {
    const w = new WorkerClass(workerPath, workerOptions('boxReplica', {
      workerData: {
        dataDir,
        dbs: [...dbs],
        intervalMs: Number(intervalMs) || PASS_INTERVAL_MS,
        target: _plainTarget(target, ownIdentity().origins),
      },
      env: { ...process.env },
    }));
    wire(w);
    return w;
  }

  try {
    worker = spawnWorker();
  } catch (error) {
    try { log(`[box-replica] worker start failed: ${(error && error.message) || error}`); } catch { /* expected: the spawn fault is already reported as not-started; a log sink fault must not mask it */ }
    return _stoppedHandle('spawn_failed', outcomes);
  }

  return {
    started: true,
    reason: 'ok',
    stop() {
      stopping = true;
      if (respawnTimer) {
        try { clearTimeoutFn(respawnTimer); } catch { /* expected: an already-fired timer needs no clear */ }
        respawnTimer = null;
      }
      try { worker.terminate(); } catch { /* expected: a worker already gone needs no stop */ }
    },
    lastOutcomes() { return outcomes.slice(); },
    status() { return { started: true, reason: 'ok', outcomes: outcomes.length }; },
  };
}

/**
 * The structured-cloneable target (plain data, no class instances): the ordered dial candidates, the
 * pool bearer, this box's peer id/instance id, and the coordinator's pin row. `ownOrigins` (this box's
 * own relay/alias origins) filters the candidate list here, on the MAIN thread, so the worker is never
 * handed a candidate that points back at this box; the key set is unchanged (the pinned shape
 * tests/box-replica-source.test.js asserts).
 */
function _plainTarget(target, ownOrigins = []) {
  if (!target || typeof target !== 'object') return null;
  const row = target.row && typeof target.row === 'object' ? target.row : null;
  const own = new Set((Array.isArray(ownOrigins) ? ownOrigins : []).map(_originOf).filter(Boolean));
  const candidates = Array.isArray(target.candidates) ? target.candidates : [];
  return {
    url: String(target.url || ''),
    candidates: candidates
      .map((candidate) => ({ kind: String((candidate && candidate.kind) || 'row'), url: String((candidate && candidate.url) || '') }))
      .filter((candidate) => !(own.size && own.has(_originOf(candidate.url)))),
    row,
    token: String(target.token || ''),
    peerId: String(target.peerId || ''),
    boxUuid: String(target.boxUuid || ''),
    instanceId: String(target.instanceId || target.peerId || ''),
  };
}

module.exports = { startBoxReplica, startBoxReplicaFromBoot, evaluateBoxReplicaGate, resolveReplicaTarget, MAX_OUTCOMES };
