'use strict';

// The box-replica WORKER THREAD.
//
// The pass itself (`lib/box-replica-source.js#runReplicaPass`) is synchronous native SQLite work (an
// online-backup copy, a full page hash) plus dial I/O; run on the main thread it would block the
// event loop — `bin/mainloop-sync-io-lint.js`'s exact concern. So the CADENCE lives here, in a
// `worker_threads` Worker: one immediate round, then one round every `PASS_INTERVAL_MS`, sequentially,
// for each REPLICA_DBS file that exists in the data dir. The main-thread client
// (`lib/box-replica-client.js`) spawns this and reads one outcome message per db pass.
//
// WHY A WORKER THREAD CAN BUILD THE TRANSPORT ITSELF (no main-thread signing hop). The outbound signer
// (`lib/peer-sign.js`) reads this machine's private key from `<dataDir>/peer-identity/member-ed25519.pem`
// — a plain file read, carried to the worker as `workerData.dataDir` (never a function: workerData is
// structured-cloned). The dial is the pinned peer transport (`lib/box-replica-transport.js` →
// `lib/peer-transport.js` `peerFetch`), a module import that runs in a worker thread unchanged. So the
// worker requires both modules itself and signs/sends in the same thread that hashes the pages: no
// per-request round trip back to the main thread, and no credential ever crosses the boundary as mutable
// state.
//
// The loop's interval is deliberately NOT `unref()`d — see `runBoxReplicaLoop`: an unref'd interval let
// the thread die after round 1. The loop also re-reads its target through the `getTarget` mailbox before
// each round, so the MAIN thread re-resolves the row/candidates/token while the snapshot work stays here
// (a boot-time outage heals without a restart).
//
// THE PER-PASS VERDICT. Where the target is re-resolved, the loop also asks for the per-pass GATE
// verdict (`lib/box-replica-client.js` re-evaluates the same predicate the boot gate used — the runtime
// pause, the env flag, and its rolling-hour byte budget). `run: false` turns that ROUND into a skip:
// no transport is built and not one byte leaves the box, and one `{type:'pass', outcome:'skipped',
// reason}` message per existing db keeps the client's ring and log lines identical to a real round. The
// mailbox therefore WAITS (bounded by `VERDICT_WAIT_MS`) for the client's reply to each `need_target`
// before the round decides: on a healthy main thread that is the same tick, and on a busy one the round
// falls back to the verdict the previous round was answered with after the bound — never a hang.
//
// A WORKER IS EXEMPT FROM THE MAIN-THREAD LINT by path (`workers/` is not walked) and, when it owns
// `parentPort` with no require-able API, by the dedicated-worker-entrypoint heuristic — but this module
// also EXPORTS its loop so `tests/box-replica-source.test.js` can drive ONE round against a fake
// transport without spawning a real thread: with no `parentPort` (a `require`, not a Worker) the
// auto-start below does nothing.
//
// The staging copy the backup-API fallback writes under `<dataDir>/box-replica-staging/<db_name>` is
// REMOVED after each pass: it is a transient copy of a possibly multi-GB file, and a pass is the only
// reader of it. A removal fault is swallowed — the next pass re-copies from scratch anyway.

const path = require('node:path');
const { parentPort, workerData } = require('node:worker_threads');
const fsp = require('node:fs').promises;

const { runReplicaPass, REPLICA_DBS, PASS_INTERVAL_MS, STAGING_DIR } = require('../lib/box-replica-source');
const { createReplicaTransport } = require('../lib/box-replica-transport');

/** Post one message to the main thread; a dead/absent port drops it (never a throw into the loop). */
function _post(message) {
  try {
    if (parentPort) parentPort.postMessage(message);
  } catch {
    /* expected: a port closed during shutdown drops the outcome — the loop is ending anyway */
  }
}

async function _exists(file) {
  try { await fsp.access(file); return true; } catch { return false; }
}

// How long a round waits for the client's per-pass verdict (see `_targetMailbox`). The client answers in
// the same tick on a healthy main thread, so this bound is only ever reached when the main thread is
// busy: the round then runs on the verdict the PREVIOUS round was answered with, one cadence stale.
const VERDICT_WAIT_MS = 1000;

/**
 * The per-pass verdict for the round about to run: the client's last answer, or `run: true` when the
 * loop was given no verdict reader (a directly driven loop, as `tests/box-replica-source.test.js` does)
 * or the reader throws — an unreadable verdict must never stop the pass loop by itself.
 *
 * @param {() => {run:boolean, reason:string}|null} [getPassVerdict]
 * @returns {{run:boolean, reason:string}}
 */
function _passVerdict(getPassVerdict) {
  if (typeof getPassVerdict !== 'function') return { run: true, reason: 'ok' };
  try {
    const verdict = getPassVerdict();
    if (verdict && verdict.run === false) return { run: false, reason: String(verdict.reason || '') || 'flag_off' };
  } catch {
    /* expected: an unreadable verdict never stops the loop -- the pass runs as it did before */
  }
  return { run: true, reason: 'ok' };
}

/**
 * ONE SKIPPED round: the client gated the pass off (a runtime pause, the env flag, or its byte budget),
 * so no transport is built and no page is read or sent. Posts the same one-`pass`-message-per-db shape a
 * real round does (for the REPLICA_DBS files that exist) with `outcome: 'skipped'` and the reason, so the
 * client's ring and its once-per-episode log lines need no second code path.
 */
async function _postSkippedRound({ dataDir, dbs, reason, nowMs = Date.now }) {
  for (const dbName of (Array.isArray(dbs) ? dbs : [])) {
    if (!(await _exists(path.join(dataDir, dbName)))) continue;
    _post({
      type: 'pass',
      dbName,
      at: Number(nowMs()) || Date.now(),
      outcome: 'skipped',
      pagesSent: 0,
      bytesSent: 0,
      snapshotSha: null,
      reason,
      errorCode: '',
      errorCause: '',
      errorOrigin: '',
      state: null,
    });
  }
}

/** Remove the fallback staging copy for `dbName` (best-effort; a fault costs only the next re-copy). */
async function _removeStaging(dataDir, dbName) {
  try { await fsp.rm(path.join(dataDir, STAGING_DIR, dbName), { force: true }); }
  catch { /* expected: a leftover staging file is removed by the next pass's mkdir/overwrite, never a fault */ }
}

/**
 * ONE round: a pass per REPLICA_DBS file that exists under `dataDir`, sequentially (never in parallel —
 * a pass reads the whole file). Returns the outcome rows in REPLICA_DBS order. Never throws: a pass
 * already reports its own faults as outcomes; a per-file surprise is caught here.
 */
async function runBoxReplicaRound({ dataDir, dbs = REPLICA_DBS, transport, nowMs = Date.now, instanceId = '', boxUuid = '' } = {}) {
  const outcomes = [];
  const names = Array.isArray(dbs) ? dbs : [];
  for (const dbName of names) {
    const at = Number(nowMs()) || Date.now();
    if (!(await _exists(path.join(dataDir, dbName)))) continue;
    let result;
    try {
      result = await runReplicaPass({ dbName, dataDir, transport, nowMs, instanceId, boxUuid });
    } catch (error) {
      // expected: runReplicaPass never throws, but a caller-side bug must not stop the other files'
      const code = String((error && error.code) || 'round_error');
      result = { outcome: 'failed', pagesSent: 0, bytesSent: 0, snapshotSha: null, errorCode: code, errorCause: '', errorOrigin: '', state: { outcome: 'failed', error_code: code } };
    }
    await _removeStaging(dataDir, dbName);
    outcomes.push({ dbName, at, ...result });
  }
  return outcomes;
}

/** The structured-cloneable target this loop dials (see lib/box-replica-client.js `_plainTarget`). */
function _candidateList(target) {
  if (!target || typeof target !== 'object') return [];
  if (Array.isArray(target.candidates) && target.candidates.length) return target.candidates;
  return target.url ? [{ kind: 'row', url: target.url }] : [];
}

/**
 * The worker's whole life: one immediate round, then a round every `intervalMs`, for as long as the
 * thread lives. Posts one `{ type: 'pass', dbName, outcome, pagesSent, bytesSent, snapshotSha, errorCode,
 * errorCause, errorOrigin, at, state? }` per db pass — `state: { outcome, error_code }` rides along on a
 * failed/refused pass, so the main-thread client can name the outcome the coordinator's ledger would —
 * `{ type: 'error', message }` for a round that fails before
 * it can report passes, and `{ type: 'need_target' }` before each round so the MAIN thread can hand back a
 * freshly re-resolved target. Returns the interval handle so a test can clear it.
 *
 * The interval is NOT `unref()`d. An unref'd interval lets the worker's event loop drain and the
 * thread exits (code 0) after the first round; the main-thread client governs shutdown through its own
 * `worker.unref()` + `stop()` (terminate), so the loop must keep the thread alive between rounds.
 *
 * @param {object} options
 * @param {string} options.dataDir the CTM data dir holding the DB files
 * @param {string[]} [options.dbs] the db names (default REPLICA_DBS)
 * @param {object} [options.target] the initial dial target (see lib/box-replica-client.js `_plainTarget`)
 * @param {number} [options.intervalMs] the pass interval (default PASS_INTERVAL_MS; floored at 1000)
 * @param {Function} [options.getTarget] `() => target` called before every round — the refresh seam the
 *   real worker wires to its `{type:'target'}` mailbox, and a test drives directly
 * @param {Function} [options.getPassVerdict] `() => {run, reason}` read after `getTarget` and BEFORE the
 *   round — the per-pass gate seam the real worker wires to the same mailbox (the client re-evaluates the
 *   pause/flag/budget predicate on every `need_target`). `run: false` posts a skipped round and builds no
 *   transport; a missing reader (or a throw) means "run", so a directly driven loop is unaffected.
 * @param {Function} [options.createTransport] the transport factory (test seam; default the pinned
 *   production transport)
 */
async function runBoxReplicaLoop({
  dataDir,
  dbs = REPLICA_DBS,
  target = null,
  intervalMs = PASS_INTERVAL_MS,
  nowMs = Date.now,
  setIntervalFn = setInterval,
  getTarget = null,
  getPassVerdict = null,
  createTransport = createReplicaTransport,
} = {}) {
  let current = target || null;
  const round = async () => {
    try {
      // Re-resolve the target BEFORE the round, so a coordinator that was unreachable at boot (or
      // is being replaced) is dialled fresh — never the boot-time address for the rest of the process.
      if (typeof getTarget === 'function') {
        const fresh = await getTarget(current);
        if (fresh) current = fresh;
      }
      // …and re-check the GATE for this round. A refused verdict skips the round outright: no
      // transport, no snapshot, no page on the wire. A pass already running is never cut short — this
      // check sits between rounds, which is also where the byte budget is read.
      const verdict = _passVerdict(getPassVerdict);
      if (verdict.run !== true) {
        await _postSkippedRound({ dataDir, dbs, reason: verdict.reason, nowMs });
        return;
      }
      const candidates = _candidateList(current);
      if (!candidates.length) {
        _post({ type: 'error', message: 'no_target' });
        return;
      }
      const transport = createTransport({
        candidates,
        token: current.token,
        peerId: current.peerId,
        row: current.row || null,
        dataDir,
        // The self-target guard's own-origin list, when the client carried one on the target (the client
        // already drops them on the main thread; this keeps the TRANSPORT's one pure filter equally
        // total, so a hand-built target can never dial this box's own relay origin either).
        selfOrigins: Array.isArray(current.selfOrigins) ? current.selfOrigins : [],
      });
      const outcomes = await runBoxReplicaRound({
        dataDir, dbs, transport, nowMs,
        instanceId: current.instanceId, boxUuid: current.boxUuid,
      });
      for (const outcome of outcomes) _post({ type: 'pass', ...outcome });
    } catch (error) {
      _post({ type: 'error', message: String((error && error.message) || error) });
    }
  };
  // ONE round at a time. A first full copy of a multi-GB file outlasts the interval; an interval that
  // starts a second round on top of it runs two passes of the same database at once (two snapshots into
  // the same box staging path, two coordinator passes competing for the link). A tick that finds a
  // round still running is skipped; the next tick after it finishes starts the next round.
  let inFlight = null;
  const tick = () => {
    if (inFlight) return null;
    inFlight = round().finally(() => { inFlight = null; });
    return inFlight;
  };
  await tick();
  const period = Math.max(1000, Number(intervalMs) || PASS_INTERVAL_MS);
  const timer = setIntervalFn(() => {
    const running = tick();
    if (running) running.catch(() => { /* expected: round() already reports its own faults via _post */ });
    return running;
  }, period);
  // NO `timer.unref()` here — the loop must keep the thread alive between rounds.
  return timer;
}

/**
 * The real-worker target mailbox. `latest` starts from `workerData.target` and is replaced by
 * every `{ type:'target', target }` message the client posts back; `passVerdict` holds the per-pass gate
 * verdict that rides with the same reply. Each round asks for a fresh target AND awaits the reply,
 * BOUNDED by `VERDICT_WAIT_MS`: the client answers in the same tick on a healthy main thread, and a reply
 * that never comes leaves the last good target and the last verdict in place after the bound (one cadence
 * stale), so a busy main thread can delay a round but can never hang it. The client always answers — a
 * `null` target means "the re-resolution failed, keep dialling what you have", not "no reply".
 *
 * @param {object} initial the boot target (`workerData.target`)
 * @param {{waitMs?:number}} [opts]
 * @returns {{getTarget:() => Promise<object|null>, passVerdict:() => object|null}}
 */
function _targetMailbox(initial, { waitMs = VERDICT_WAIT_MS } = {}) {
  let latest = initial || null;
  let verdict = null;
  let pending = null;
  if (parentPort) {
    parentPort.on('message', (message) => {
      if (!message || typeof message !== 'object' || message.type !== 'target') return;
      if (message.target) latest = message.target;
      if (message.verdict && typeof message.verdict === 'object') verdict = message.verdict;
      if (pending) { const settle = pending; pending = null; settle(); }
    });
  }
  return {
    getTarget: async () => {
      _post({ type: 'need_target' });
      await new Promise((settle) => {
        const finish = () => { pending = null; clearTimeout(timer); settle(); };
        const timer = setTimeout(finish, Math.max(0, Number(waitMs) || 0));
        if (timer && typeof timer.unref === 'function') timer.unref();
        pending = finish;
      });
      return latest;
    },
    passVerdict: () => verdict,
  };
}

// Auto-start ONLY when loaded as a Worker (parentPort set). A `require` (the test) starts nothing.
if (parentPort) {
  const mailbox = _targetMailbox(workerData.target);
  runBoxReplicaLoop({
    dataDir: workerData.dataDir,
    dbs: workerData.dbs || REPLICA_DBS,
    target: workerData.target,
    intervalMs: workerData.intervalMs,
    getTarget: mailbox.getTarget,
    getPassVerdict: mailbox.passVerdict,
  }).catch((error) => _post({ type: 'error', message: String((error && error.message) || error) }));
}

module.exports = { runBoxReplicaRound, runBoxReplicaLoop };
