'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');
// The boot-time root hand-over. `server.js:17` verified this
// process's roots as its first statement; a worker_thread cannot see them (its own V8 isolate has its
// own module registry), so the pool reads what the parent verified and passes it as worker input.
const { listVerifiedRoots } = require('@memda/shared/platform/secure-fs.js');
const { workerOptions } = require('@memda/shared/worker-heap-options');
const { createLanePriorityQueue } = require('./lane-priority-queue');
const { buildWarmPlanKey, createWarmPlanCache } = require('./launch-plan-warm-cache');
const trustedRepos = require('./trusted-repos');

// The timeout default and the typed error live in a leaf module (its header says why); both are
// re-exported below unchanged.
const { LAUNCH_PLAN_DEFAULT_REQUEST_TIMEOUT_MS, LaunchPlanUnavailableError } = require('./launch-plan-errors');

// A generation is allocated by the DURABLE allocator or not at all. These two codes are the
// typed refusal for "no allocator is wired" and "the allocator answered with something that
// cannot be a generation" — never a process-local counter and never a clock.
const LAUNCH_GENERATION_UNAVAILABLE_CODE = 'launch_generation_unavailable';
const LAUNCH_GENERATION_INVALID_CODE = 'launch_generation_invalid';

// A generation refusal that already names its own reason. Both code families end with the same
// distinctive suffix — this module's `launch_generation_invalid` / `launch_generation_unavailable`
// and the durable store's `coding_model_generation_invalid` / `coding_model_generation_unavailable`
// — so the predicate is deliberately suffix-based rather than importing across modules: nothing
// may relabel an `invalid` floor as `unavailable` (a retry that can never succeed).
function isTypedGenerationRefusal(error) {
  const code = String(error?.code || '');
  return code.endsWith('generation_invalid') || code.endsWith('generation_unavailable');
}

// A rejected request must be able to say when the worker that owned it is really gone.
//
// The pool could not answer that before: `retireWorker` rejected before its
// unawaited `terminate()`, `close()` rejected before awaiting its workers, and a slot that had
// already retired was cleared (`slot.worker = null`) so `close()` could no longer see it. A caller
// that cleaned up private files on rejection therefore raced the writer — the exact class of bug
// this fence removes.
//
// The fence is additive and private: `workerQuiesced` is a NON-ENUMERABLE `Promise<void>` attached
// to each request's OWN error object (never to a shared one), so every existing caller keeps its
// current behaviour and nothing new crosses the wire.
function attachWorkerQuiescence(error, quiesced, operationCode = '') {
  Object.defineProperty(error, 'workerQuiesced', {
    value: quiesced || Promise.resolve(),
    enumerable: false,
    writable: false,
    configurable: false,
  });
  if (operationCode) {
    // A bounded native operation code is preserved for the caller that asked for the operation,
    // WITHOUT changing the public `launch_preflight_unavailable` code (kept as `.code`).
    Object.defineProperty(error, 'operationCode', {
      value: String(operationCode).slice(0, 64),
      enumerable: false,
      writable: false,
      configurable: false,
    });
  } else {
    Object.defineProperty(error, 'operationCode', {
      value: '',
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }
  return error;
}

// A per-request error. `retireWorker` is reached from several paths with an error that may be shared
// (a pool-level failure) or already carrying a `detail` (a timeout), so the object a caller receives
// is always freshly built from that source rather than mutated in place.
function perRequestError(source, quiesced, operationCode = '') {
  const message = String((source && source.message) || 'Launch planning failed');
  const detail = source && typeof source === 'object' ? source.detail : undefined;
  const error = detail && Object.keys(detail).length
    ? new LaunchPlanUnavailableError(message, { detail })
    : new LaunchPlanUnavailableError(message);
  return attachWorkerQuiescence(error, quiesced, operationCode);
}

// A request whose preparation ran a HOST phase (a private reservation plus the bounded inspector
// child) owns TWO writers, not one. `preparationQuiesced` is the aggregate the client must await: the
// host phase's own teardown AND the worker's writer fence. It is additive and non-enumerable, and it is
// NEVER satisfied by the worker fence alone.
const LAUNCH_PLAN_PREPARATION_CODES = Object.freeze({
  // The host phase's teardown could not be PROVEN (an inspector whose owned group was already gone, or
  // a private reservation whose guarded cleanup failed). Capacity is withheld and the obligation is
  // reported, never silently retried or cleared.
  CLEANUP_UNKNOWN: 'launch_plan_preparation_cleanup_unknown',
});

class LaunchPlanPreparationCleanupUnknownError extends Error {
  constructor(requestId, cause) {
    super('launch plan host-phase teardown could not be proven');
    this.name = 'LaunchPlanPreparationCleanupUnknownError';
    this.code = LAUNCH_PLAN_PREPARATION_CODES.CLEANUP_UNKNOWN;
    this.requestId = requestId;
    this.cause = cause;
  }
}

// The AGGREGATE fence ONE host-phase request is judged on — by its caller AND by the
// pool's own slot release, so the two can never disagree about when the preparation is quiescent:
//
//   * `hostFence` is the ACTUAL host callback's own promise settlement (the pool creates it from the
//     real callback call, never from a client declaration). An ordinary fulfillment OR rejection
//     proves the callback ended; a rejection carrying `cleanupUnproven: true` does NOT, and is
//     propagated as its own static typed error instead of being turned into a resolved proof.
//   * `workerFence` is this REQUEST's own worker-phase proof: its terminal outcome, or — when the
//     request is retired — the owning instance's actual exit/termination. A persistent worker does
//     not have to exit for a completed operation, so the instance barrier is not used here.
//
// Both are awaited; the aggregate resolves only once both have settled.
function prepareAggregateFence(requestId, hostFence, workerFence) {
  const host = hostFence || Promise.resolve();
  const worker = workerFence || Promise.resolve();
  return host.then(
    () => worker,
    (cause) => { throw new LaunchPlanPreparationCleanupUnknownError(requestId, cause); },
  );
}

function attachPreparationQuiescence(error, aggregate) {
  // Observed BEFORE it can reject, so an unobserved compound fence is never reported as an unhandled
  // rejection — while a caller that awaits the SAME promise still sees the rejection.
  const observed = aggregate.then(() => undefined);
  observed.catch(() => { /* expected: the compound preparation fence is deliberately observed here so a caller that only inspects `preparationQuiesced` never produces an unhandled rejection; a caller that awaits the SAME promise still sees the rejection. */ });
  Object.defineProperty(error, 'preparationQuiesced', {
    value: observed,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return error;
}

function _deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) _deepFreeze(child);
  return Object.freeze(value);
}

/*
 * The opaque per-preparation attempt token. It rides on the frozen plan under a
 * module-private, ENUMERABLE Symbol — trusted object-spread copies (e.g.
 * lib/launch-model-override.js's rebindCodexForkLaunchPlan) keep it by identity, while JSON,
 * structured-clone and every worker/browser payload drop it, so no worker or client can ever
 * supply one. It is (re)written on EVERY admitted preparation, including a warm-cache hit.
 */
const ATTEMPT_TOKEN = Symbol('launchPlanAttempt');

function planAttempt(plan) {
  return plan && typeof plan === 'object' ? plan[ATTEMPT_TOKEN] : undefined;
}

function deepFreezePlan(result, sessionId, generation, attempt) {
  const plan = {
    ...result,
    schemaVersion: 1,
    sessionId: String(sessionId || ''),
    generation: Math.max(1, Number(generation) || 1),
    args: Object.freeze(Array.isArray(result?.args) ? result.args.slice() : []),
    projectEnv: Object.freeze({ ...(result?.projectEnv || {}) }),
    maintenance: Object.freeze({ ...(result?.maintenance || {}) }),
  };
  if (attempt !== undefined) plan[ATTEMPT_TOKEN] = attempt;
  return _deepFreeze(plan);
}

// The repo trust
// TRI-STATE is read HERE, on the main thread, once per dispatch — never inside the worker and never
// cached across requests, so a revocation applies to the very next launch (the spec's own rule). The
// worker is a `worker_threads.Worker` with its own module registry; it cannot see the main thread's
// settings snapshot, so the decision travels with the job message instead.
//
// It is the WHOLE tri-state, never just a list: `enforce:false` (the flag is not literal `true`, or the
// read failed — the ordinary state on a build that has never written the flag) means every directory is
// trusted, while `enforce:true` with an empty list means the owner trusts nothing. A bare list cannot
// tell those apart, and confusing them is a real bug.
function readTrustedRepoState() {
  try {
    const state = trustedRepos.readTrustState();
    return {
      enforce: state.enforce === true,
      state: typeof state.state === 'string' ? state.state : 'unreadable',
      list: Array.isArray(state.list) ? state.list : [],
      reason: typeof state.reason === 'string' ? state.reason : null,
    };
  } catch (error) {
    // REPORT: an unreachable/throwing read is a FAILED read ⇒ enforcement OFF (degrade open, the
    // prior behaviour), never a default-deny of every launch.
    return { enforce: false, state: 'unreadable', list: [], reason: (error && error.message) || String(error) };
  }
}

// The ONE wire shape for a dispatch. `trustedRepoState` is host-injected: it is ALWAYS this main-thread
// read, so a spec that happens to carry the key (or a host-phase callback that returns one) can never
// widen or narrow trust.
function buildPrepareMessage(requestId, spec) {
  return {
    type: 'prepare',
    requestId,
    spec: { ...(spec && typeof spec === 'object' ? spec : {}), trustedRepoState: readTrustedRepoState() },
  };
}

// The pool used to be exactly one worker
// with no dispatch queue of its own — every prepare() call posted straight to
// the single worker instance and trusted the worker's own message handler to
// process requests one at a time. Two changes here:
//   - `poolSize` (default 1, unchanged behavior) grows the pool to N
//     independent worker "slots", each running at most one request at a time.
//   - a two-lane priority queue (interactive/background, lib/lane-priority-queue.js)
//     replaces "fire and let the worker sort it out": a request only reaches a
//     worker when a slot is actually free, and the interactive lane always
//     drains first — so a burst of background maintenance work can never sit
//     ahead of a real activation in the dispatch order.
// A single slot with all-interactive (or all-background) traffic degrades to
// exactly the old fire-immediately behavior, since prepareLaunchPlan() itself
// runs synchronously start-to-finish inside the worker (see launch-plan-worker.js) —
// there was never real concurrency to lose.
function createLaunchPlanPool(options = {}) {
  const WorkerImpl = options.WorkerImpl || Worker;
  const workerPath = options.workerPath || path.join(__dirname, 'launch-plan-worker.js');
  const poolSize = Math.max(1, Number(options.poolSize) || 1);
  const requestTimeoutMs = Math.max(1, Number(options.requestTimeoutMs) || LAUNCH_PLAN_DEFAULT_REQUEST_TIMEOUT_MS);
  const restartBackoffMs = Math.max(10, Number(options.restartBackoffMs) || 100);
  const restartBackoffMaxMs = Math.max(restartBackoffMs, Number(options.restartBackoffMaxMs) || 2_000);
  // With >=2 slots, one slot is reserved for
  // interactive traffic by construction — background items are gated in pump()
  // so they can never occupy every slot, which is exactly what let two
  // background-lane requests (boot readiness refresh, configuration
  // maintenance) starve an interactive restore at boot. poolSize 1 has no
  // slot to spare, so this is off by default there (byte-for-byte unchanged
  // single-worker behavior) — no env flag, derived purely from poolSize.
  // The reservation needs at least two slots to mean anything —
  // at poolSize 1, poolSize-1 === 0, so taking an explicit `true` override
  // literally would make the background cap zero and deadlock all
  // background traffic (queued forever until timeout). A constructor option
  // must never be able to do that, so `true` is ignored (not honored) at
  // poolSize 1; only an explicit `false` can ever change the outcome there
  // (a no-op, since the gate never fires without >=2 slots anyway).
  const reserveInteractiveSlot = poolSize >= 2 && options.reserveInteractiveSlot !== false;
  const pending = new Map(); // requestId -> { resolve, reject, timer, queuedAt, dispatchedAt }
  // Requests that were already SETTLED (retired worker, host-phase failure, dispatch
  // failure) but still hold their slot's capacity, because one of the two phase proofs this request
  // owns has not settled yet. Kept separately from `pending` so `close()` can join a record that an
  // earlier rejection already removed from `pending` — never only the still-pending ones.
  const draining = new Map(); // requestId -> entry
  const laneQueue = createLanePriorityQueue({ lanes: ['interactive', 'background'] });
  let nextRequestId = 1;
  let closed = false;
  let poolLastError = '';
  let restartCount = 0; // monotonic — never decremented by a successful 'online', unlike slot.restartAttempts

  // Host-phase (preparation) bookkeeping. `cleanupUnknown` records host teardowns that could not
  // be PROVEN — deliberately kept OUT of `pending` and never cleared by status/close/restart/retry —
  // and `quarantinedSlots` withholds that capacity so no replacement is admitted into it.
  const cleanupUnknown = new Map(); // requestId -> frozen record
  const quarantinedSlots = new Set(); // slot indexes whose capacity is withheld

  // Every worker instance this pool has started and not yet seen exit. `close()` must be able
  // to join a worker whose slot has ALREADY been cleared by retireWorker, so the tracking
  // cannot live on the slot alone. The exit barrier is a one-shot promise per instance, resolved by
  // the pool's own 'exit' listener — never by a new timer.
  const liveInstances = new Set();
  const exitedInstances = new WeakSet();
  const quiescenceRecords = new WeakMap(); // instance -> { promise, resolve, resolved, terminationStarted }

  // ONE memoized quiescence record per worker instance. It is resolved by the instance's OWN exit OR
  // by a `terminate()` that FULFILS — whichever happens first — and by nothing else. In particular a
  // REJECTED `terminate()` leaves it pending, because a rejection is not proof that the worker
  // stopped.
  function quiescenceRecord(instance) {
    let record = quiescenceRecords.get(instance);
    if (record) return record;
    let resolve;
    const promise = new Promise((settle) => { resolve = settle; });
    promise.catch(() => { /* expected: this record's promise is stored and awaited by `close()`/retire paths; observing it here only stops an unreferenced rejection from being reported as unhandled, and never resolves or hides the instance barrier. */ });
    record = { promise, resolve, resolved: exitedInstances.has(instance), terminationStarted: false };
    quiescenceRecords.set(instance, record);
    if (record.resolved) resolve();
    else if (typeof instance.once === 'function') instance.once('exit', () => markInstanceExited(instance));
    return record;
  }

  function markInstanceExited(instance) {
    if (!instance) return;
    exitedInstances.add(instance);
    liveInstances.delete(instance);
    const record = quiescenceRecords.get(instance);
    if (record && !record.resolved) {
      record.resolved = true;
      record.resolve();
    }
  }

  function quiescenceFor(instance) {
    if (!instance) return Promise.resolve();
    return quiescenceRecord(instance).promise;
  }

  // A successful `terminate()` IS proof the worker stopped; a REJECTED terminate is not, and falls
  // back to the instance's own exit signal ("A rejected terminate call is not success; use the
  // actual exit signal as the authoritative fallback").
  //
  // The returned barrier is NOT `await terminate()`. A `terminate()` that stays PENDING while
  // the worker actually exits would strand every caller that awaits this — so termination is started
  // once, in the background with its outcome observed, and the barrier resolves from whichever proof
  // arrives first.
  function terminateInstance(instance) {
    if (!instance) return Promise.resolve();
    const record = quiescenceRecord(instance);
    if (record.resolved || record.terminationStarted) return record.promise;
    record.terminationStarted = true;
    if (typeof instance.terminate !== 'function') {
      return record.promise;
    }
    Promise.resolve()
      .then(() => instance.terminate())
      .then(
        () => {
          // A fulfilled terminate is proof the worker stopped.
          if (!record.resolved) {
            record.resolved = true;
            record.resolve();
          }
        },
        () => {
          /* REPORT: a rejected terminate is NOT proof; the instance's own exit resolves the barrier. */
        },
      )
      .catch(() => { /* expected: a rejected terminate() is NOT exit proof; the instance's own exit signal resolves the barrier, so this rejection is observed only to avoid an unhandled-rejection report. */ });
    return record.promise;
  }

  const slots = Array.from({ length: poolSize }, (_unused, index) => ({
    index,
    worker: null,
    ready: false,
    restartTimer: null,
    restartAttempts: 0,
    restartNotBefore: 0,
    lastError: '',
    busyRequestId: 0, // 0 == free
    busyLane: null,
  }));

  function busyCountForLane(lane) {
    return slots.filter(s => s.busyRequestId && s.busyLane === lane).length;
  }

  // The quiescence fence for ONE pending request.
  //
  // A request that never reached a worker owns no writer, so its fence is ALREADY fulfilled —
  // it must never be handed the aggregate barrier of unrelated workers. A DISPATCHED request gets the
  // barrier of the very instance that holds it.
  function fenceForRequest(requestId) {
    const slot = slots.find((candidate) => candidate.busyRequestId === requestId);
    if (!slot || !slot.worker) return Promise.resolve();
    return quiescenceFor(slot.worker);
  }

  // ---- host-phase phase proofs ------------------------------------------------------------------
  //
  // A host-phase request owns TWO writers, and neither one is a client declaration:
  //
  //   * the HOST callback — the pool's `entry.hostFence`, created in `dispatchHostPhase` from the real
  //     callback promise, so it settles when that callback actually settles;
  //   * the worker phase — `entry.workerProof`, settled by this request's terminal worker outcome
  //     (result or error: a persistent worker does not have to exit for a completed operation) or, if
  //     the owning instance is retired, by that instance's ACTUAL exit/termination (a rejected
  //     `terminate()` is not proof and falls back to the exit signal).
  //
  // A request that never reached a worker has an already-FULFILLED worker proof, and one whose callback
  // never ran has an already-fulfilled host proof, so neither can hang on a promise nobody will settle.
  function createWorkerPhaseProof() {
    let resolveProof;
    const proof = new Promise((resolve) => { resolveProof = resolve; });
    return { proof, resolveProof };
  }

  function settleWorkerPhase(entry, proof) {
    if (!entry || entry.workerPhaseSettled) return;
    entry.workerPhaseSettled = true;
    Promise.resolve(proof).then(
      () => entry.resolveWorkerPhase(),
      () => entry.resolveWorkerPhase(),
    ).catch(() => { /* expected: both settlement branches already resolve the worker phase; this observation only marks the promise handled, and an unexpected throw inside `resolveWorkerPhase` is reported by the pool's own slot accounting rather than swallowed here. */ });
  }

  function preparationFence(entry, requestId) {
    return prepareAggregateFence(requestId, entry && entry.hostFence, entry && entry.workerProof);
  }

  function detachCallerAbort(entry) {
    if (!entry || typeof entry.detachCallerAbort !== 'function') return;
    const detach = entry.detachCallerAbort;
    entry.detachCallerAbort = null;
    detach();
  }

  // Every pending request gets its OWN error object carrying its OWN quiescence fence: a caller must
  // never be able to observe (or mutate) another request's error, and must never wait on a worker
  // that was not running its request.
  function rejectPending(source) {
    for (const [requestId, entry] of pending) {
      clearTimeout(entry.timer);
      detachCallerAbort(entry);
      // A host-phase request is cancelled through its own controller and its aggregate fence is what the
      // caller must await; everything else keeps the worker-only fence.
      if (entry.beforeDispatch) {
        entry.hostController.abort();
        // A request that never reached a worker has nothing to prove; one that did is proven by the
        // exit/termination of the very instance `close()` is joining below.
        settleWorkerPhase(entry, fenceForRequest(requestId));
        const workerFence = fenceForRequest(requestId);
        entry.reject(attachPreparationQuiescence(
          perRequestError(source, workerFence),
          preparationFence(entry, requestId),
        ));
        continue;
      }
      entry.reject(perRequestError(source, fenceForRequest(requestId)));
    }
    pending.clear();
  }

  function scheduleRestart(slot) {
    if (closed || slot.restartTimer) return;
    restartCount += 1;
    const delay = Math.min(restartBackoffMaxMs, restartBackoffMs * (2 ** slot.restartAttempts));
    slot.restartAttempts += 1;
    slot.restartNotBefore = Date.now() + delay;
    slot.restartTimer = setTimeout(() => {
      slot.restartTimer = null;
      startWorker(slot);
      pump();
    }, delay);
    if (typeof slot.restartTimer.unref === 'function') slot.restartTimer.unref();
  }

  function retireWorker(slot, instance, error, { terminate = true } = {}) {
    if (slot.worker !== instance) return;
    slot.worker = null;
    slot.ready = false;
    slot.lastError = String(error?.message || error || 'Launch planning worker unavailable');
    poolLastError = slot.lastError;
    // Only the ONE request this slot was actually running is affected — a
    // multi-slot pool must not punish requests running on (or queued behind)
    // other, healthy slots for one slot's failure.
    const requestId = slot.busyRequestId;
    slot.busyRequestId = 0;
    slot.busyLane = null;
    // The fence and the teardown are the SAME action, taken once. Creating the fence is what
    // asks the owned worker to stop; awaiting it is what proves it did — including the fallback to
    // the worker's own exit signal when `terminate()` rejects (a rejection is not proof).
    const quiesced = terminate ? terminateInstance(instance) : quiescenceFor(instance);
    quiesced.catch(() => { /* expected: the same fence is retained on the slot and awaited by the retiring-worker barrier, so this observation only prevents an unhandled-rejection report while the caller keeps the real outcome. */ });
    if (requestId) {
      const entry = pending.get(requestId);
      if (entry) {
        pending.delete(requestId);
        // The host phase's own controller is aborted on EVERY retirement — before the
        // request's deadline is cleared — so a retired preparation can never keep running its inspector
        // on a clock of its own.
        entry.hostController.abort();
        clearTimeout(entry.timer);
        detachCallerAbort(entry);
        // The worker phase is proven over by the OWNER's actual exit/termination — never by the
        // intention to terminate it.
        settleWorkerPhase(entry, quiesced);
        const workerError = perRequestError(error, quiesced);
        entry.reject(entry.beforeDispatch
          ? attachPreparationQuiescence(workerError, preparationFence(entry, requestId))
          : workerError);
        // A host-phase request keeps its capacity until its HOST teardown is proven as well, so no
        // replacement is admitted into this slot while the preparation may still own resources.
        holdSlotForEntry(slot, requestId, entry);
      }
    }
    scheduleRestart(slot);
  }

  function startWorker(slot) {
    if (closed || slot.worker || slot.restartTimer) return;
    if (Date.now() < slot.restartNotBefore) {
      scheduleRestart(slot);
      return;
    }
    try {
      // The verified roots travel as worker input (structured-cloned tokens, never re-derived): the
      // lock the worker acquires is the same lock the parent acquired, for the same home, so the ACL
      // fact the parent READ at boot is the fact the worker may rely on. Read at spawn time, so a
      // worker started after boot still gets the current set; on POSIX the list is always empty and
      // the worker's install is a no-op.
      const instance = new WorkerImpl(workerPath, workerOptions('launchPlan', { workerData: { verifiedRoots: listVerifiedRoots() } }));
      slot.worker = instance;
      liveInstances.add(instance);
      if (typeof instance.unref === 'function') instance.unref();
      instance.on('online', () => {
        if (slot.worker !== instance) return;
        slot.ready = true;
        slot.lastError = '';
        slot.restartAttempts = 0;
        slot.restartNotBefore = 0;
      });
      instance.on('message', message => {
        if (slot.worker !== instance) return;
        // The worker posts `{ type: 'progress', step,
        // elapsedMs }` with NO requestId of its own (see refreshLaunchMaintenance's
        // postProgress in lib/launch-plan-worker.js) — it must be resolved to the pending
        // entry via the SLOT's busyRequestId, not `message.requestId` (always undefined for
        // this message type), or every progress message is silently dropped before the
        // generic `pending.get(message?.requestId)` lookup below ever sees it. Handled here,
        // before that lookup, since a `progress` message is not a terminal outcome for the
        // request — record the latest step/elapsedMs (used for the maintenance-timings log
        // line below, and for the `lastStep=` detail on a timeout) and keep waiting.
        if (message?.type === 'progress') {
          const entry = pending.get(slot.busyRequestId);
          if (!entry) return;
          entry.lastStep = String(message.step || '');
          entry.lastElapsedMs = Number(message.elapsedMs) || 0;
          entry.progress = entry.progress || {};
          entry.progress[entry.lastStep] = entry.lastElapsedMs;
          entry.totalMs = (entry.totalMs || 0) + entry.lastElapsedMs;
          return;
        }
        const entry = pending.get(message?.requestId);
        if (!entry) return;
        pending.delete(message.requestId);
        clearTimeout(entry.timer);
        detachCallerAbort(entry);
        const heldRequestId = message.requestId;
        if (slot.busyRequestId === message.requestId) {
          slot.busyRequestId = 0;
          slot.busyLane = null;
        }
        // Request SETTLEMENT is separate from SLOT RELEASE. A host-phase request holds the capacity
        // until its host teardown is proven too, so the slot is never reused while the preparation may
        // still own resources.
        //
        // This terminal message IS this request's worker-phase proof: every writer for the operation is
        // finished, and the persistent worker does not have to exit for that to be true.
        if (entry.beforeDispatch) settleWorkerPhase(entry, Promise.resolve());
        holdSlotForEntry(slot, heldRequestId, entry);
        if (message.type === 'result') {
          entry.resolve(message.result);
          if (entry.progress) {
            const p = entry.progress;
            // The worker's own totalMs (real wall-clock across all 4 steps, from
            // refreshLaunchMaintenance's startedAt to the skill-walk completing) wins when the
            // result carries it; entry.totalMs is only a step-elapsedMs SUM (never a wall-clock
            // span -- gaps between steps, e.g. unrelated work between mcpEnsure and skillWalk,
            // are not in it), so it is logged under its own name rather than as `totalMs`.
            const workerTotalMs = Number(message.result?.maintenance?.timing?.totalMs);
            const totalField = Number.isFinite(workerTotalMs)
              ? `totalMs=${workerTotalMs}`
              : `stepSumMs=${entry.totalMs ?? -1}`;
            // eslint-disable-next-line no-console
            console.log(`[launch-plan] maintenance timings rolloutIdxMs=${p.rolloutIdx ?? -1} cliMs=${p.cli ?? -1} mcpEnsureMs=${p.mcpEnsure ?? -1} skillWalkMs=${p.skillWalk ?? -1} ${totalField}`);
          }
        } else {
          // A worker-reported operation error is terminal: the worker has already finished every
          // writer for this request (its terminal message is the fence), so no further wait is owed.
          const workerError = perRequestError(
            { message: message?.error?.message || 'Launch planning failed' },
            Promise.resolve(),
            message?.error?.code,
          );
          // A request that also ran a HOST phase carries the compound fence, so the caller never
          // mistakes the worker's writer fence for the whole preparation being quiesced.
          entry.reject(entry.beforeDispatch
            ? attachPreparationQuiescence(workerError, preparationFence(entry, message.requestId))
            : workerError);
        }
        pump();
      });
      instance.on('error', error => {
        retireWorker(slot, instance, new LaunchPlanUnavailableError(error?.message || String(error)));
        pump();
      });
      instance.on('exit', code => {
        // Marked unconditionally: `close()` joins instances whose slot was already cleared, and a
        // barrier taken after this point must resolve immediately rather than never.
        markInstanceExited(instance);
        if (!closed) {
          retireWorker(slot, instance, new LaunchPlanUnavailableError(`Launch planning worker exited (${code})`), { terminate: false });
          pump();
        }
      });
    } catch (error) {
      slot.worker = null;
      slot.ready = false;
      slot.lastError = String(error?.message || error);
      poolLastError = slot.lastError;
      scheduleRestart(slot);
    }
  }

  function freeSlot() {
    // Matches the earlier single-worker behavior of dispatching as soon as a
    // worker instance exists — 'online' is a readiness signal for getStatus(),
    // not a gate on postMessage (worker_threads queues messages internally
    // before the thread is fully up).
    return slots.find(slot => slot.worker && !slot.busyRequestId && !quarantinedSlots.has(slot.index));
  }

  // Reject ONE pending request with the fences it actually owns, and never free a quarantined slot.
  function rejectEntry(requestId, source, operationCode = '') {
    const entry = pending.get(requestId);
    if (!entry) return false;
    pending.delete(requestId);
    clearTimeout(entry.timer);
    detachCallerAbort(entry);
    // The request owns no worker writer at any of this function's call sites (it was rejected before or
    // without a worker phase), so its worker-phase proof is settled explicitly here.
    settleWorkerPhase(entry, Promise.resolve());
    const error = perRequestError(source, fenceForRequest(requestId), operationCode);
    entry.reject(entry.beforeDispatch
      ? attachPreparationQuiescence(error, preparationFence(entry, requestId))
      : error);
    return true;
  }

  // A caller abort of a host-phase request that has NOT been admitted to a slot rejects
  // and removes it IMMEDIATELY — without ever invoking its callback — instead of leaving it in the lane
  // queue until its own timeout. Once the callback HAS been invoked, the callback observes the abort
  // through `ctx.signal` and its own settlement (and only that) ends the request, so this function
  // deliberately does nothing in that case.
  function abortQueuedEntry(requestId, entry) {
    if (!pending.has(requestId)) return;
    if (slots.some((slot) => slot.busyRequestId === requestId)) return;
    pending.delete(requestId);
    clearTimeout(entry.timer);
    entry.abortSettled = true;
    detachCallerAbort(entry);
    // Nothing was ever posted for this request, so its worker-phase proof is fulfilled.
    settleWorkerPhase(entry, Promise.resolve());
    entry.reject(attachPreparationQuiescence(
      perRequestError(new LaunchPlanUnavailableError('Launch planning aborted before admission'), Promise.resolve()),
      preparationFence(entry, requestId),
    ));
    pump();
  }

  // The host phase's teardown could not be proven: the capacity is WITHHELD (no replacement is admitted
  // into it) and the obligation is recorded where no status/close/restart/retry can clear it.
  function quarantineSlot(slot, requestId, cause) {
    quarantinedSlots.add(slot.index);
    if (!cleanupUnknown.has(requestId)) {
      cleanupUnknown.set(requestId, Object.freeze({
        requestId,
        phase: 'draining-host-teardown-unproven',
        code: LAUNCH_PLAN_PREPARATION_CODES.CLEANUP_UNKNOWN,
        reason: String((cause && cause.code) || (cause && cause.message) || 'unknown'),
      }));
    }
  }

  // Hold this slot's capacity for one request whose settlement is already published, until BOTH of the
  // phase proofs it owns have settled. This is used instead of clearing `busyRequestId` so no
  // replacement can be admitted into capacity a host phase may still be using.
  function holdSlotForEntry(slot, requestId, entry) {
    if (!entry || !entry.beforeDispatch) return;
    slot.busyRequestId = requestId;
    slot.busyLane = entry.lane || null;
    releaseSlotWhenQuiesced(slot, requestId, entry);
  }

  // Free a slot only once BOTH phases that held it have proven they are finished — the
  // ACTUAL host callback settlement AND this request's own worker-phase completion. A host fence that
  // has ALREADY settled does NOT free the slot by itself: the worker may still be running THIS request.
  // A rejected aggregate is UNKNOWN teardown: the capacity is quarantined and the obligation recorded,
  // never reused. Nothing here waits on the caller's file cleanup — files own their resources and the
  // pool fence owns actual execution, which is what keeps this from deadlocking on a fence the caller
  // itself fulfils.
  function releaseSlotWhenQuiesced(slot, requestId, entry) {
    // Registered while the capacity is still held, so `close()` can join a record an earlier rejection
    // already removed from `pending`.
    if (draining.get(requestId) !== entry) draining.set(requestId, entry);
    const release = (cause) => {
      if (draining.get(requestId) === entry) draining.delete(requestId);
      detachCallerAbort(entry);
      if (slot.busyRequestId === requestId) {
        slot.busyRequestId = 0;
        slot.busyLane = null;
      }
      if (cause) quarantineSlot(slot, requestId, cause);
      pump();
    };
    // ONE reaction with BOTH handlers: the rejection is observed here (never unhandled) and the release
    // happens in as few microtask hops as the aggregate itself allows.
    preparationFence(entry, requestId)
      .then(() => release(null), (cause) => release(cause))
      .catch(() => { /* expected: both branches of the fence already ran `release`; this observation exists only because `release` may itself throw on an unknown teardown, which the retained cleanup ledger reports instead. */ });
  }

  function pump() {
    if (closed) return;
    let slot = freeSlot();
    while (slot) {
      const item = laneQueue.peek();
      if (!item) break;
      // A background item may not take the last free slot when
      // interactive traffic is entitled to reserve it — this is a hard cap on
      // concurrent background occupancy (poolSize - 1), not a conditional
      // check against currently-queued interactive work, so it holds even
      // while no interactive request is in flight. Interactive items are
      // never gated. Leaving the item in the queue (not popping it) means a
      // background-only queue simply waits here until a lane rule elsewhere
      // frees a slot for it.
      if (reserveInteractiveSlot && item.lane === 'background' && busyCountForLane('background') >= poolSize - 1) {
        break;
      }
      laneQueue.pop();
      const entry = pending.get(item.requestId);
      if (!entry) { slot = freeSlot(); continue; } // request already settled (e.g. timed out) while queued
      slot.busyRequestId = item.requestId;
      slot.busyLane = item.lane;
      entry.dispatchedAt = Date.now();
      // A HOST-phase request is admitted through the SAME slot first; the worker spec it returns is
      // what gets posted, so host and worker phases can never overlap beyond the pool's real width.
      if (entry.beforeDispatch) {
        entry.phase = 'host';
        dispatchHostPhase(slot, item, entry);
        slot = freeSlot();
        continue;
      }
      entry.phase = 'worker';
      try {
        slot.worker.postMessage(buildPrepareMessage(item.requestId, item.spec));
      } catch (error) {
        // Leave busyRequestId set: retireWorker rejects exactly the request the slot was
        // running, which is this one — zeroing it first would strand the request in
        // `pending` until its own timeout fires.
        retireWorker(slot, slot.worker, new LaunchPlanUnavailableError(error?.message || 'Launch planning dispatch failed'));
      }
      slot = freeSlot();
    }
    // No free slot right now — make sure every slot at least has a worker
    // (or a restart scheduled) so the queue eventually drains.
    for (const s of slots) if (!s.worker && !s.restartTimer) startWorker(s);
  }

  function dispatchHostPhase(slot, item, entry) {
    const requestId = item.requestId;
    const instance = slot.worker;
    // The host fence IS the actual beforeDispatch execution, not a client declaration: it settles when that
    // callback settles (an ordinary rejection still proves the callback ENDED; a cleanupUnproven rejection does not).
    let spec;
    try {
      spec = entry.beforeDispatch({
        requestId,
        lane: item.lane,
        spec: item.spec,
        signal: entry.hostController.signal,
      });
    } catch (error) {
      spec = Promise.reject(error);
    }
    entry.hostFence = Promise.resolve(spec).then(() => undefined, (error) => {
      if (error && error.cleanupUnproven === true) throw error;
    });
    entry.hostFence.catch(() => { /* expected: `hostFence` is awaited by the request's own aggregate fence (and by close(), which rethrows `cleanupUnproven`); this observation only keeps an un-awaited rejection from being reported as unhandled. */ });
    Promise.resolve(spec).then(
      (resolvedSpec) => {
        // Re-checked AFTER the callback: the request may have been cancelled/closed, the slot retired, or
        // the worker instance replaced while the host phase ran. Nothing is posted in those cases.
        if (closed) {
          rejectEntry(requestId, new LaunchPlanUnavailableError('Launch planning pool is closed'));
          releaseSlotWhenQuiesced(slot, requestId, entry);
          return;
        }
        if (entry.hostController.signal.aborted) {
          rejectEntry(requestId, new LaunchPlanUnavailableError('Launch planning aborted during preparation'));
          releaseSlotWhenQuiesced(slot, requestId, entry);
          return;
        }
        if (slot.worker !== instance || slot.busyRequestId !== requestId) {
          releaseSlotWhenQuiesced(slot, requestId, entry);
          return;
        }
        entry.phase = 'worker';
        try {
          instance.postMessage(buildPrepareMessage(requestId, resolvedSpec));
        } catch (error) {
          retireWorker(slot, instance, new LaunchPlanUnavailableError(error?.message || 'Launch planning dispatch failed'));
        }
      },
      (error) => {
        // A host-phase failure: no worker was ever asked to run this request, so the slot goes back to
        // the pool as soon as the host phase's own teardown is proven. An unproven teardown is NOT
        // turned into an ordinary resolved proof: the aggregate fence rejects (quarantining the
        // capacity) because `entry.hostFence` rethrows `cleanupUnproven` failures.
        rejectEntry(requestId, new LaunchPlanUnavailableError(
          String((error && error.message) || error || 'Launch planning preparation failed'),
        ), String((error && error.code) || ''));
        releaseSlotWhenQuiesced(slot, requestId, entry);
      },
    ).catch(() => { /* expected: the host callback's own settlement is what `entry.hostFence` records and awaits; this observation prevents a duplicate unhandled-rejection report for the same callback. */ });
  }

  for (const slot of slots) startWorker(slot);

  return {
    /**
     * @param {object} spec
     * @param {{lane?:string, signal?:AbortSignal, beforeDispatch?:Function}} [options]
     *   `beforeDispatch` is HOST-ONLY: it is stored on the pending entry and NEVER sent to a worker. It
     *   is called AFTER this request has been admitted into a slot (so the pool's real width bounds the
     *   host phase too), and it returns the serializable worker spec to post.
     */
    prepare(spec = {}, { lane, signal, beforeDispatch } = {}) {
      // Closed before dispatch: nothing was ever posted to a worker, so the fence is already
      // resolved and a caller awaiting it never blocks.
      if (closed) {
        return Promise.reject(perRequestError(
          new LaunchPlanUnavailableError('Launch planning pool is closed'),
          Promise.resolve(),
        ));
      }
      // Once EVERY slot's capacity is quarantined, no free slot can ever drain the lane
      // queue again, so enqueueing here would leak every spec until its own timeout fires ("no free slot
      // will ever drain cancelled items"). The refusal happens BEFORE the enqueue, keeps the existing
      // public `launch_preflight_unavailable` code, and carries only a STATIC reason — never a path.
      if (quarantinedSlots.size >= poolSize) {
        return Promise.reject(perRequestError(
          new LaunchPlanUnavailableError('Launch planning unavailable: host-phase teardown unproven', {
            detail: { reason: LAUNCH_PLAN_PREPARATION_CODES.CLEANUP_UNKNOWN },
          }),
          Promise.resolve(),
        ));
      }
      const requestId = nextRequestId++;
      const resolvedLane = lane === 'interactive' ? 'interactive' : 'background';
      return new Promise((resolve, reject) => {
        // The host phase gets its OWN cancellable signal, aborted by the caller's signal, by an enqueue
        // timeout and by close(). It is a host-side controller only — no signal is cloned onto the wire.
        const hostController = new AbortController();
        const timer = setTimeout(() => {
          const entry = pending.get(requestId);
          if (!entry) return;
          const slot = slots.find(s => s.busyRequestId === requestId);
          // A host-phase request reports its own phase, so a timeout during preparation is never
          // mistaken for a worker timeout (or the reverse).
          const phase = entry.phase === 'host' ? 'host' : (slot ? 'running' : 'queued');
          const now = Date.now();
          const queuedMs = now - (entry.queuedAt || now);
          const runningMs = entry.dispatchedAt ? now - entry.dispatchedAt : 0;
          // A progress message that arrived before expiry names which maintenance step
          // was still running when the timeout fired — folded into the same parenthesis
          // (omitted when no progress ever arrived for this request).
          const lastStepDetail = entry.lastStep ? `, lastStep=${entry.lastStep} at ${entry.lastElapsedMs}ms` : '';
          const message = `Launch planning timed out after ${requestTimeoutMs}ms (phase=${phase}, queuedMs=${queuedMs}, runningMs=${runningMs}${lastStepDetail})`;
          const detail = {
            phase,
            queuedMs,
            runningMs,
            lastStep: entry.lastStep,
            lastElapsedMs: entry.lastElapsedMs,
            poolSize,
            queueDepth: laneQueue.size(),
          };
          const error = new LaunchPlanUnavailableError(message, { detail });
          // Today a
          // real-launch timeout is a diagnostic row with no log line at all -- one line here so
          // `grep '\[launch-plan\] timeout'` in ctm.log finds every one, named to its last step.
          // eslint-disable-next-line no-console
          console.log(`[launch-plan] timeout sessionId=${spec.sessionId || '-'} lane=${resolvedLane} phase=${phase} lastStep=${entry.lastStep || '-'} runningMs=${runningMs} queuedMs=${queuedMs} queueDepth=${laneQueue.size()}`);
          if (slot) {
            if (entry.beforeDispatch) hostController.abort();
            retireWorker(slot, slot.worker, error);
          } else {
            // Still queued (every slot busy/down, or gated by the interactive
            // reservation) — drop it without tearing down a worker (it is
            // asserted by tests, never a restart trigger). No worker ever ran this
            // request, so its fence is already resolved.
            pending.delete(requestId);
            hostController.abort();
            detachCallerAbort(entry);
            // No worker was ever asked to run this request: its worker-phase proof is fulfilled, and a
            // queued host-phase request's host proof is likewise fulfilled because its callback never ran
            // An explicitly FULFILLED aggregate, never a missing one.
            settleWorkerPhase(entry, Promise.resolve());
            const queuedError = perRequestError(error, Promise.resolve());
            reject(entry.beforeDispatch
              ? attachPreparationQuiescence(queuedError, preparationFence(entry, requestId))
              : queuedError);
          }
          pump();
        }, requestTimeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        const entry = {
          resolve,
          reject,
          timer,
          requestId,
          queuedAt: Date.now(),
          dispatchedAt: 0,
          // A host-phase request reports its own phase from the moment it exists, so a timeout during
          // preparation is never mistaken for a worker timeout (or the reverse).
          phase: typeof beforeDispatch === 'function' ? 'host' : 'queued',
          spec,
          lane: resolvedLane,
          hostController,
          hostFence: null,
          workerProof: null,
          workerPhaseSettled: true,
          resolveWorkerPhase: null,
          detachCallerAbort: null,
          abortSettled: false,
        };
        if (typeof beforeDispatch === 'function') {
          entry.beforeDispatch = beforeDispatch;
          // This request owns a worker phase too, so its proof is a REAL deferred —
          // settled by the terminal worker outcome or by the owning instance's actual exit/termination.
          const proof = createWorkerPhaseProof();
          entry.workerProof = proof.proof;
          entry.resolveWorkerPhase = proof.resolveProof;
          entry.workerPhaseSettled = false;
          if (signal && typeof signal.addEventListener === 'function') {
            const onCallerAbort = () => {
              // The host phase observes cancellation through its OWN signal...
              hostController.abort();
              // ...and a request still waiting in the queue is rejected and removed immediately, WITHOUT
              // ever invoking its callback, instead of idling until the enqueue timeout fires.
              abortQueuedEntry(requestId, entry);
            };
            // Detached when the request fully settles: this pool never keeps a listener — and
            // therefore a reference to its own entry — on a caller-owned signal afterwards.
            entry.detachCallerAbort = () => {
              try {
                signal.removeEventListener('abort', onCallerAbort);
              } catch {
                /* expected: a caller-owned AbortSignal whose owner has already gone cannot accept a
                   removeEventListener, and there is nothing left to detach in that case; the request's
                   own settlement path (not this listener) is what releases the slot. */
              }
            };
            if (signal.aborted) entry.abortSettled = true;
            else signal.addEventListener('abort', onCallerAbort, { once: true });
          }
        }
        if (entry.abortSettled) {
          // Already aborted at admission: never enqueued, never invoked.
          clearTimeout(timer);
          detachCallerAbort(entry);
          settleWorkerPhase(entry, Promise.resolve());
          reject(attachPreparationQuiescence(
            perRequestError(new LaunchPlanUnavailableError('Launch planning aborted before admission'), Promise.resolve()),
            preparationFence(entry, requestId),
          ));
          return;
        }
        pending.set(requestId, entry);
        laneQueue.push(resolvedLane, { requestId, spec, lane: resolvedLane });
        pump();
      });
    },
    getStatus: () => ({
      ready: slots.some(s => s.ready),
      closed,
      pending: pending.size,
      lastError: poolLastError,
      restarting: slots.some(s => !!s.restartTimer),
      poolSize,
      queueDepth: laneQueue.size(),
      busyBackground: busyCountForLane('background'),
      busyInteractive: busyCountForLane('interactive'),
      restarts: restartCount,
      // Additive, host-phase only. `quarantined` is capacity withheld because a host teardown
      // could not be proven; `cleanupUnknown` is the retained obligation count. Neither redefines
      // `ready`/`pending`/`queueDepth`. `draining` counts requests that are already settled but still
      // hold capacity until BOTH of their phase proofs settle.
      quarantined: quarantinedSlots.size,
      cleanupUnknown: cleanupUnknown.size,
      draining: draining.size,
    }),
    async close() {
      closed = true;
      for (const slot of slots) if (slot.restartTimer) clearTimeout(slot.restartTimer);
      // Join EVERY instance this pool ever started and has not seen exit — not only the ones
      // still named by a slot. `retireWorker` clears `slot.worker`, so a worker that was already
      // retiring would otherwise be invisible here and could outlive the shutdown.
      const instances = Array.from(liveInstances);
      const barrier = Promise.all(instances.map((instance) => terminateInstance(instance))).then(() => undefined);
      barrier.catch(() => { /* expected: close() awaits this barrier immediately below and reports an unproven teardown itself, so the observation only prevents an unhandled-rejection report during shutdown. */ });
      // The host phases of the requests being cancelled are joined too. They are collected BEFORE
      // the rejection (the fence exists as soon as the entry does) and awaited AFTER the known worker
      // joins, so close() never fails fast while a worker is still being joined. Requests that an
      // EARLIER rejection already removed from `pending` but which still hold capacity are
      // joined as well, both before and after the rejection below, so a record can never be missed by
      // moving between the two sets.
      const collectHostFences = () => {
        const fences = [];
        for (const entry of pending.values()) if (entry.beforeDispatch) fences.push(preparationFence(entry, entry.requestId));
        for (const entry of draining.values()) if (entry.beforeDispatch) fences.push(preparationFence(entry, entry.requestId));
        return fences;
      };
      const hostFences = collectHostFences();
      // Each pending request is rejected with ITS OWN fence (a queued request's is already
      // fulfilled), while `barrier` stays the aggregate this call awaits.
      rejectPending(new LaunchPlanUnavailableError('Launch planning pool closed'));
      for (const slot of slots) {
        slot.worker = null;
        slot.ready = false;
      }
      await barrier;
      // Now join the host phases. An UNKNOWN teardown is propagated as its own static typed error — one
      // report, never a claim that everything joined, and no new deadline to make the join "bounded".
      const settled = await Promise.allSettled([...hostFences, ...collectHostFences()]);
      const unproven = settled.find((result) => result.status === 'rejected');
      if (unproven) throw unproven.reason;
      // A teardown that was ALREADY recorded as unproven is quarantined — its record left
      // `draining` the moment it settled — so joining `pending`/`draining` alone would let a later close()
      // report a clean shutdown while `cleanupUnknown` is non-empty. The retained ledger is durable:
      // report the SAME static typed error (static message, `cause: null`, no path) and KEEP the entries,
      // so repeated closes keep reporting and the capacity stays withheld.
      if (cleanupUnknown.size > 0) {
        throw new LaunchPlanPreparationCleanupUnknownError(Array.from(cleanupUnknown.keys())[0], null);
      }
    },
  };
}

function createLaunchPlanCoordinator(options = {}) {
  const prepare = options.prepare || options.pool?.prepare?.bind(options.pool);
  if (typeof prepare !== 'function') throw new TypeError('launch plan prepare function is required');
  // `allocateGeneration({ sessionId, minimumGeneration }) => Promise<{ generation }>` is the
  // ONE allocator. The coordinator no longer mints generations itself — the maps below are a
  // monotonic in-process MEMORY of what the durable allocator already handed out (so a pending
  // older prepare can be recognized as stale without a round trip), never a source. A missing
  // allocator is a typed `launch_generation_unavailable` refusal, never a local counter or a
  // Date.now() fallback: a process-local counter is exactly what used to reset on restart and
  // let a surviving provider process outrank (or be outranked by) a historical timestamp.
  const allocateGeneration = options.allocateGeneration;
  const states = new Map();
  const generations = new Map();
  // The CURRENT preparation attempt per session — private coordinator state (never a
  // serializable plan field, and never derived from anything a worker or client sent). Every
  // status transition that carries a plan has to name this exact attempt, so a plan from a
  // replaced attempt can never spawn, go live, block or fail a newer lifetime. The entry also
  // remembers WHICH generation it was admitted for: a generation that was ever prepared is no
  // longer a bare reservation, even after a later transition drops the plan field from `states`.
  const attempts = new Map();
  let attemptSequence = 0;
  const mintAttempt = () => Object.freeze({ id: ++attemptSequence });
  // Warm-plan reuse. Disabled via options.warmPlanCacheEnabled:false
  // (server.js gates this on CTM_LAUNCH_PLAN_CACHE) — the cache object always
  // exists (cheap), it's just never consulted/written when disabled.
  const warmPlanCacheEnabled = options.warmPlanCacheEnabled !== false;
  const warmPlanCache = options.warmPlanCache || createWarmPlanCache(options.warmPlanCacheOptions);

  function transition(sessionId, generation, status, extra = {}) {
    const current = states.get(sessionId);
    if (current && current.generation !== generation) return false;
    // A newer durable RESERVATION supersedes this generation for status ownership too.
    // Without this, a prepare that was already awaiting when a newer launch reserved could
    // still walk its (now superseded) generation up to spawning/live.
    if ((Number(generations.get(sessionId)) || 0) > generation) return false;
    states.set(sessionId, Object.freeze({ sessionId, generation, status, updatedAt: Date.now(), ...extra }));
    return true;
  }

  /*
   * The plan handed to a status transition must be the frozen plan THIS coordinator prepared for
   * that exact generation — proved by the module-private attempt token it carries. An old plan (a
   * replaced attempt, or one prepared before a newer reservation) is refused rather than allowed
   * to move the session: the retry that replaced it is the only preparation that owns the
   * lifetime. `undefined`/`null` is the deliberate "no plan yet" case, handled by the callers that
   * may legitimately have none.
   */
  function planIsCurrentAttempt(sessionId, generation, plan) {
    const entry = attempts.get(sessionId);
    const attempt = planAttempt(plan);
    return !!entry && attempt !== undefined && entry.attempt === attempt
      && entry.generation === generation && Number(plan.generation) === generation;
  }

  // A planless blocked/failed transition describes exactly ONE thing: a reservation that was
  // CANCELLED before any preparation was admitted. So it is allowed only for the latest generation
  // this coordinator reserved AND only while no attempt has ever been admitted FOR THAT GENERATION
  // (a status transition drops the plan field, so "no current plan" is not the test — the attempt
  // ledger is). A planless arbitrary generation, and any generation that already owns an attempt
  // (ready, replacement, or mid-transition), can never be moved this way.
  function planlessTransitionAllowed(sessionId, generation) {
    const entry = attempts.get(sessionId);
    return (Number(generations.get(sessionId)) || 0) === generation
      && !(entry && entry.generation === generation);
  }

  function attemptIsCurrent(sessionId, generation, attempt) {
    const entry = attempts.get(sessionId);
    return !!entry && entry.attempt === attempt && entry.generation === generation
      && states.get(sessionId)?.generation === generation
      && (Number(generations.get(sessionId)) || 0) === generation;
  }

  // Highest generation this process already knows for a session: the latest durable
  // reservation it has seen and the latest prepared/transitioned one. Used as the floor the
  // allocator must clear, so a caller-supplied floor can only ever RAISE it.
  function knownGenerationFloor(sessionId) {
    return Math.max(
      Number(generations.get(sessionId)) || 0,
      Number(states.get(sessionId)?.generation) || 0,
    );
  }

  return {
    async reserveGeneration(sessionId, floor) {
      const id = String(sessionId || '');
      // Only an ABSENT floor means "no caller floor". A present value that
      // is not a non-negative safe integer (a numeric string, a fraction, a negative, NaN,
      // Infinity, null, an object) is a typed refusal — never a silent 0, because lowering a
      // floor is exactly how a retired owner becomes admissible again. The durable store's own
      // normalizeMinimum() draws the same line, so the two agree instead of one coercing.
      if (floor !== undefined && (!Number.isSafeInteger(floor) || floor < 0)) {
        throw new LaunchPlanUnavailableError('launch generation floor must be a non-negative safe integer', {
          code: LAUNCH_GENERATION_INVALID_CODE,
          detail: { sessionId: id, floor: Number.isSafeInteger(floor) ? floor : null },
        });
      }
      const minimumGeneration = Math.max(floor ?? 0, knownGenerationFloor(id));
      if (typeof allocateGeneration !== 'function') {
        throw new LaunchPlanUnavailableError('durable launch generation allocator is unavailable', {
          code: LAUNCH_GENERATION_UNAVAILABLE_CODE,
          detail: { sessionId: id, minimumGeneration },
        });
      }
      let allocation;
      try {
        allocation = await allocateGeneration({ sessionId: id, minimumGeneration });
      } catch (error) {
        // A refusal that already names its own reason keeps it — an
        // `…generation_invalid` floor can never succeed, so relabelling it `…unavailable` would
        // send the caller into a retry that cannot work. This covers BOTH families by their
        // distinctive suffix (this module's `launch_generation_*` and the runtime store's
        // `coding_model_generation_*`) so the mapping survives every layer without coupling the
        // two modules. Unknown driver errors keep the pool's existing unavailable shape, so every
        // caller's existing catch/cleanup path (blocked/failed transition, latch release) applies.
        if (error instanceof LaunchPlanUnavailableError || isTypedGenerationRefusal(error)) throw error;
        throw new LaunchPlanUnavailableError(error?.message || 'durable launch generation allocation failed', {
          code: LAUNCH_GENERATION_UNAVAILABLE_CODE,
          detail: { sessionId: id, minimumGeneration },
        });
      }
      const generation = allocation?.generation;
      if (!Number.isSafeInteger(generation) || generation <= minimumGeneration) {
        throw new LaunchPlanUnavailableError('durable launch generation allocator returned an invalid generation', {
          code: LAUNCH_GENERATION_INVALID_CODE,
          detail: { sessionId: id, minimumGeneration, generation: Number.isSafeInteger(generation) ? generation : null },
        });
      }
      // Monotonic MEMORY, even when two allocations resolve out of order: the later-resolving
      // smaller answer is still returned to its own caller (whose plan is stale by then), but
      // it must never LOWER the remembered maximum the next floor is computed from.
      generations.set(id, Math.max(Number(generations.get(id)) || 0, generation));
      return generation;
    },
    async prepare(sessionId, generation, spec, options = {}) {
      // The coordinator remembers a prepare's generation as a floor, so a
      // non-finite/negative/fractional one must never enter that map (it would poison every later
      // floor comparison). Refuse typed, before any state is written.
      if (!Number.isSafeInteger(generation) || generation <= 0) {
        throw new LaunchPlanUnavailableError('launch plan generation must be a positive safe integer', {
          code: LAUNCH_GENERATION_INVALID_CODE,
          detail: { sessionId: String(sessionId || '') },
        });
      }
      const current = states.get(sessionId);
      const latestReserved = Number(generations.get(sessionId)) || 0;
      // A newer durable reservation supersedes this prepare even when no state row was ever
      // written for the newer generation yet.
      if (latestReserved > generation) return { status: 'stale', generation };
      if (current && current.generation > generation) return { status: 'stale', generation };
      /*
       * A second preparation of the SAME generation is legitimate in exactly ONE shape —
       * an explicit replacement of the current `ready` attempt (the transcript-rung retry: the
       * archived copy came back, so the launch must be re-planned under the ONE generation already
       * reserved). The caller proves it means the current attempt by handing that plan back as
       * `replacesPlan`. Everything else at an equal generation stays stale: an ordinary duplicate
       * or concurrent call (no `replacesPlan`), a replacement while preparing/spawning/live, or a
       * plan from an attempt that is no longer current.
       */
      const replacement = !!current && current.generation === generation && current.status === 'ready'
        && planIsCurrentAttempt(sessionId, generation, options?.replacesPlan);
      if (current && current.generation === generation && !replacement) return { status: 'stale', generation };
      generations.set(sessionId, Math.max(latestReserved, generation));
      // A fresh opaque attempt for EVERY admitted preparation; the previous one is dead from here
      // on, so a plan it already handed out can no longer move this session.
      const attempt = mintAttempt();
      attempts.set(sessionId, { attempt, generation });
      states.set(sessionId, Object.freeze({ sessionId, generation, status: 'preparing', updatedAt: Date.now() }));

      // A re-activation of the SAME session within the warm window, with none
      // of (transcript mtime+size, cwd, codex config.toml mtime, CLI version
      // stamp) having moved, reuses the last prepared plan verbatim — skips the
      // launch-plan-pool worker round trip entirely. Callers opt in by passing
      // spec.warmPlanInputs (see lib/launch-plan-warm-cache.js); omitting it
      // (or clearing it themselves) is an implicit "always recompute".
      // An explicit replacement bypasses the cache: the caller is saying the previous plan is no
      // longer valid, so replaying it would defeat the retry it asked for.
      const warmKey = !replacement && warmPlanCacheEnabled && spec?.warmPlanInputs ? buildWarmPlanKey({ ...spec.warmPlanInputs,
        requestedLaunch: JSON.stringify([String(spec.cmd || ''), Array.isArray(spec.args) ? spec.args.map(String) : [], String(spec.modelId || '')]) }) : '';
      if (warmKey) {
        const cachedPlan = warmPlanCache.get(sessionId, warmKey);
        if (cachedPlan && states.get(sessionId)?.generation === generation
            && (Number(generations.get(sessionId)) || 0) === generation) {
          // The cached plan is re-stamped with THIS attempt (it keeps the stale one otherwise).
          const plan = deepFreezePlan(cachedPlan, sessionId, generation, attempt);
          transition(sessionId, generation, 'ready', { plan, warm: true });
          return { status: 'ready', plan, warm: true };
        }
      }

      try {
        const result = await prepare({ ...spec, sessionId, generation }, { lane: spec?.lane });
        // Generation AND attempt are re-proved after the worker await: a replacement admitted while
        // this one was in flight owns the session now, so this result is stale — never ready, never
        // live, and never written to the warm cache.
        if (!attemptIsCurrent(sessionId, generation, attempt)) return { status: 'stale', generation };
        const plan = deepFreezePlan(result, sessionId, generation, attempt);
        transition(sessionId, generation, 'ready', { plan });
        if (warmKey) warmPlanCache.set(sessionId, warmKey, plan);
        return { status: 'ready', plan };
      } catch (error) {
        if (attemptIsCurrent(sessionId, generation, attempt)) {
          transition(sessionId, generation, 'failed', { code: error?.code || 'launch_plan_failed' });
        }
        if (error instanceof LaunchPlanUnavailableError) throw error;
        throw new LaunchPlanUnavailableError(error?.message || 'Launch planning failed');
      }
    },
    // Spawning/live ALWAYS require the current plan: a reservation with no preparation has nothing
    // to spawn, and an old attempt must never walk a name it no longer owns up the lifecycle.
    markSpawning: (sessionId, generation, plan) => planIsCurrentAttempt(sessionId, generation, plan)
      && transition(sessionId, generation, 'spawning'),
    markLive: (sessionId, generation, plan) => planIsCurrentAttempt(sessionId, generation, plan)
      && transition(sessionId, generation, 'live'),
    // Blocked/failed may be planless (a cancelled reservation), but only for the latest reserved
    // generation — and an OLD plan is refused even when that generation is still the latest.
    markBlocked: (sessionId, generation, code, plan) => (plan === undefined || plan === null
      ? planlessTransitionAllowed(sessionId, generation) : planIsCurrentAttempt(sessionId, generation, plan))
      && transition(sessionId, generation, 'blocked', { code: String(code || '') }),
    markFailed: (sessionId, generation, code, plan) => (plan === undefined || plan === null
      ? planlessTransitionAllowed(sessionId, generation) : planIsCurrentAttempt(sessionId, generation, plan))
      && transition(sessionId, generation, 'failed', { code: String(code || '') }),
    /**
     * The PURE current-generation fence a native lead launch holds
     * across its awaited preparation boundaries.
     *
     * `getState` is NOT usable for this: it lags by design while an async launch-plan metadata read is
     * in flight (the state row still names the previous generation until `prepare` writes the new one),
     * so a caller that fenced on it could reject a genuinely current attempt or accept a superseded one.
     * `generations` is the coordinator's own latest-RESERVED generation map and the only fact that is
     * already correct the moment `reserveGeneration` returns.
     *
     * Purely observational: no state mutation, no registry, no timer. A malformed session id or
     * generation (and a session that has never reserved — unknown, never assumed current) is `false`,
     * so the fence is conservative on every input it cannot prove.
     */
    isCurrentGeneration(sessionId, generation) {
      if (typeof sessionId !== 'string' || sessionId === '') return false;
      if (!Number.isSafeInteger(generation) || generation < 1) return false;
      return generations.get(sessionId) === generation;
    },
    getState: sessionId => states.get(sessionId) || null,
    diagnostics: () => Array.from(states.values()).slice(-100),
  };
}

module.exports = {
  LaunchPlanUnavailableError,
  LAUNCH_GENERATION_UNAVAILABLE_CODE,
  LAUNCH_GENERATION_INVALID_CODE,
  LAUNCH_PLAN_DEFAULT_REQUEST_TIMEOUT_MS,
  createLaunchPlanCoordinator,
  createLaunchPlanPool,
  deepFreezePlan,
};
