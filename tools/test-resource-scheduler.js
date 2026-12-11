#!/usr/bin/env node
'use strict';

const { normalizeResourceClasses } = require('./test-fixture');
const fs = require('node:fs');
// Import the port-block width
// instead of duplicating the literal 64.
const { PORT_BASE: BROKER_PORT_BASE, PORT_RANGE_END: BROKER_PORT_RANGE_END, PORT_BLOCK_SIZE: BROKER_PORT_BLOCK_SIZE, resolveExclusiveToken, ADMISSION_EXIT_CODE } = require('./test-slot-broker');
const { descriptorFromGrant, withExcludedPorts, getLogicalReleaseWaiter } = require('./test-slot-delegation');

const SCHEDULER_RELEASE_WAITERS = new WeakMap();

const EXCLUSIVE_RESOURCES = new Set(['browser', 'package-network', 'platform-service']);
// The resource classes whose lease
// actually binds a port block on the host -- local-server (a live server on
// a claimed port), browser (Playwright, serves on a port), platform-service.
// fixed-port -- a server test pinned to one
// literal port number -- is port-bearing too, so its lease is clamped to the
// port-slot band even when it carries no local-server class of its own.
// package-network is host-wide-exclusive but never binds a port, so it is
// NOT here -- everything else (pure, filesystem, sqlite-writer:*) is
// port-less and can grow past MAX_PORT_SLOTS while the host is idle.
const PORT_BEARING_RESOURCES = new Set(['local-server', 'fixed-port', 'browser', 'platform-service']);

class TestResourceScheduler {
  // One PRIVATE per-scheduler map of UNRESOLVED post-grant
  // admission failures. Each entry owns its exact record + broker lease, a
  // per-entry re-entrancy latch, an attempt count and the last typed outcome. A
  // lease successfully handed to its caller never enters this map, a pre-grant
  // rejection has no broker lease to own, and the only public view is the
  // data-only `snapshot().failedAdmissions` summary -- no owner-bearing field is
  // exposed. The one process-lifetime backstop below is SHARED with the separate
  // failed-release collection (`#failedAdmissionBackstop` also covers it).
  #failedAdmissions = new Map();

  // A SEPARATE per-scheduler map of unresolved REQUESTED
  // releases of loans this scheduler really handed to a caller -- disjoint from
  // the admission map above, because a handed-off loan is never a failed
  // admission. Each entry owns that loan's exact record + broker lease, its own
  // re-entrancy latch, an attempt count, the last typed outcome and its
  // completion flag; the ONLY public view is the data-only pending
  // `snapshot().failedReleases` summary. All of its machinery is true `#private`
  // (no overridable underscore method ever receives the retained authority).
  #failedReleases = new Map();
  #failedAdmissionBackstop = null;
  // True only while THIS scheduler is inside its own `process.on('exit', ...)`
  // call. It separates "an install is in flight" from "there is eligible debt", suppresses a
  // nested removal of a not-yet-attached callback, and lets the install's own `finally` reconcile
  // live eligibility afterwards. Never a second listener, never a public flag.
  #failedReleaseBackstopInstalling = false;
  // >0 for the WHOLE duration of the process exit pass -- both collections,
  // their summary sync and the diagnostic writes. `_drain()` refuses to start queued work while it
  // is non-zero, so the exit path's no-drain contract is transitive instead of per-call-site.
  #exitRecoveryDepth = 0;

  // `slotBroker`, when
  // set, gates every lease on a host-wide HostSlotBroker.acquire() -- the
  // in-process limits below (resourceLimits, maxConcurrent, the
  // browser/platform-service/package-network EXCLUSIVE_RESOURCES tokens for
  // sqlite-writer:*) stay as today; the three host-wide exclusive tokens are
  // instead serialized by the broker's own tokens/<name>/ (a live lease still
  // records them in `tokens`/`resources` for compatibility, it just no longer
  // enforces them via `heldTokens`). Ports for a `local-server` lease come from
  // the granted slot's 64-wide block instead of this scheduler's own
  // portStart/portEnd band; `heldPorts` stays for intra-process bookkeeping
  // (avoiding a collision between two local-server leases in the SAME process
  // that happen to land on the same slot in sequence).
  constructor({ maxConcurrent = 8, portStart = BROKER_PORT_BASE, portEnd = BROKER_PORT_RANGE_END, resourceLimits = {}, slotBroker = null, excludedPorts = [] } = {}) {
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw new Error('maxConcurrent must be a positive integer');
    if (!Number.isSafeInteger(portStart) || !Number.isSafeInteger(portEnd) || portStart < 1 || portEnd > 65535 || portStart > portEnd) {
      throw new Error('invalid scheduler port range');
    }
    this.maxConcurrent = maxConcurrent;
    this.portStart = portStart;
    this.portEnd = portEnd;
    this.resourceLimits = {
      filesystem: maxConcurrent,
      'local-server': 1,
      // A fixed port number is a host-wide
      // exclusive resource -- default 1, overridable by a caller's resourceLimits.
      'fixed-port': 1,
      ...resourceLimits,
    };
    this.slotBroker = slotBroker;
    this.excludedPorts = new Set([...(excludedPorts || []), ...(slotBroker?.excludedPorts || [])]);
    this.queue = [];
    this.active = new Map();
    this.heldTokens = new Set();
    this.resourceCounts = new Map();
    this.heldPorts = new Set();
    this.nextLeaseId = 1;
  }

  // The broker-mediated exclusive token for this resource set, or null. Only
  // the three host-wide tokens map onto the broker -- sqlite-writer:* stays
  // in-process only (never crosses processes, so the broker has no opinion).
  // The name goes through
  // the SAME resolveExclusiveToken() tools/with-test-slots.js uses for
  // `--exclusive <token>` (one definition, in tools/test-slot-broker.js) --
  // otherwise a `resources: ['browser']` lease asks for the bare `browser`
  // token while a render phase in the same worktree holds
  // `browser@<sha1(cwd)[0:8]>`, and the two never exclude each other.
  // platform-service/package-network resolve to themselves (host-wide).
  _brokerExclusiveFor(resources) {
    for (const resource of resources) {
      if (EXCLUSIVE_RESOURCES.has(resource)) return resolveExclusiveToken(resource);
    }
    return null;
  }

  // True iff this lease's resource vector binds a
  // port -- a named port-bearing class, OR an explicit portCount > 0 (a
  // caller that requests ports directly without one of the named classes).
  // This is what HostSlotBroker.capacityFor/(_resourceRequest) needs to
  // decide whether the lease stays MAX_PORT_SLOTS-clamped or may grow to the
  // host's full physical core count.
  _bearsPort(resources, portCount) {
    return (Number(portCount) || 0) > 0 || resources.some((resource) => PORT_BEARING_RESOURCES.has(resource));
  }

  // `signal` is threaded to the
  // broker's own acquire() (see _finalize) so a broker wait can never outlive
  // the caller's own ceiling -- the launcher passes the per-attempt process-
  // timeout signal. It has no effect on the in-process queue wait itself
  // (queueing on maxConcurrent/resourceLimits has never been abortable, and
  // this change doesn't add that).
  acquire({ id, resources = ['pure'], resource, portCount, signal } = {}) {
    let normalized;
    try { normalized = normalizeResourceClasses(resources); } catch (error) { return Promise.reject(error); }
    const requestedPorts = normalized.includes('local-server') ? Math.max(1, Number(portCount) || 1) : 0;
    if (!Number.isSafeInteger(requestedPorts)) return Promise.reject(new Error('portCount must be an integer'));
    const portCeiling = this.slotBroker ? BROKER_PORT_BLOCK_SIZE : (this.portEnd - this.portStart + 1);
    if (requestedPorts > portCeiling) return Promise.reject(new Error('requested port set exceeds scheduler range'));
    // An incoming acquisition reconciles unresolved failed
    // admissions BEFORE the queue is drained, so a restored cleanup hands the
    // slot back to the requests that were already waiting (the drain below
    // keeps that arrival order).
    this._reconcileFailedAdmissions({ drain: false });
    return new Promise((resolve, reject) => {
      const request = { id: String(id || `request-${this.nextLeaseId}`), resources: normalized, resource, portCount: requestedPorts, signal, queuedAt: Date.now() };
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      const onAbort = () => {
        const index = this.queue.indexOf(request);
        if (index < 0) return; // broker acquisition owns cancellation after dequeue
        this.queue.splice(index, 1);
        const error = new Error('test resource admission aborted'); error.name = 'AbortError';
        cleanup(); reject(error); this._drain();
      };
      request.resolve = (value) => { cleanup(); resolve(value); };
      request.reject = (error) => { cleanup(); reject(error); };
      this.queue.push(request);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort(); else this._drain();
    });
  }

  _tokensFor(resources) {
    const tokens = [];
    for (const resource of resources) {
      // With a broker, the three host-wide exclusive tokens are serialized by
      // the broker's tokens/<name>/ instead of this in-process heldTokens Set
      // (two processes sharing one in-process Set would never see each
      // other) -- see _brokerExclusiveFor.
      if (this.slotBroker && EXCLUSIVE_RESOURCES.has(resource)) continue;
      if (EXCLUSIVE_RESOURCES.has(resource) || resource.startsWith('sqlite-writer:')) tokens.push(resource);
    }
    return tokens;
  }

  _availablePorts(count) {
    const ports = [];
    for (let port = this.portStart; port <= this.portEnd && ports.length < count; port += 1) {
      if (!this.heldPorts.has(port)) ports.push(port);
    }
    return ports.length === count ? ports : null;
  }

  _canAcquire(request) {
    if (this.active.size >= this.maxConcurrent) return null;
    const tokens = this._tokensFor(request.resources);
    if (tokens.some((token) => this.heldTokens.has(token))) return null;
    for (const resource of request.resources) {
      const limit = this.resourceLimits[resource];
      if (Number.isSafeInteger(limit) && limit >= 0 && (this.resourceCounts.get(resource) || 0) >= limit) return null;
    }
    // Broker mode: the actual port numbers aren't known until the broker
    // grants a slot (see _finalize) -- only the in-process limits above gate
    // admission into "active" here.
    if (this.slotBroker) return { tokens, ports: null };
    const ports = this._availablePorts(request.portCount);
    if (request.portCount && !ports) return null;
    return { tokens, ports: ports || [] };
  }

  _releaseRecord(record) {
    this.active.delete(record.leaseId);
    for (const token of record.tokens) this.heldTokens.delete(token);
    for (const resource of record.resources) {
      const next = Math.max(0, (this.resourceCounts.get(resource) || 0) - 1);
      if (next) this.resourceCounts.set(resource, next);
      else this.resourceCounts.delete(resource);
    }
    for (const port of record.ports || []) this.heldPorts.delete(port);
  }

  // The ordinary local unwind for a loan whose release was POSITIVELY completed:
  // stamp the record and hand its in-process accounting back exactly once. The
  // no-broker fast path and the failed-release recovery both end here, so a
  // completion can never decrement twice.
  #completeLocalRelease(record) {
    const active = this.active.get(record.leaseId);
    if (active) {
      active.releasedAt = new Date().toISOString();
      this._releaseRecord(active);
    }
  }

  // The public, synchronous, non-throwing reconciliation
  // primitive: one attempt per pending entry, and queued work is woken after any
  // real progress (or when nothing is left pending).
  retryFailedAdmissions() {
    return this._reconcileFailedAdmissions({ drain: true });
  }

  // ONE entry's cleanup attempt, with the live-map identity guard that makes a
  // STALE entry object (already reconciled by a nested pass while this pass was
  // running) a pure no-op: a claim is never released twice, and its local
  // accounting is never removed twice.
  //   -> { stale: true }                     already gone from the live map
  //   -> { busy: true }                      another pass owns this attempt
  //   -> { outcome: 'released' | 'refused' | 'threw' }
  // The attempt counter moves exactly once, immediately before the ONE broker
  // release call; a matching success removes the entry and releases the local
  // record exactly once.
  _retryFailedAdmission(entry) {
    const leaseId = entry.record.leaseId;
    if (this.#failedAdmissions.get(leaseId) !== entry) return { stale: true };
    if (entry.busy) return { busy: true };
    entry.busy = true;
    entry.attempts += 1;
    let outcome;
    try {
      outcome = entry.brokerLease.release() === false ? 'refused' : 'released';
    } catch {
      // A cleanup failure is retained as a typed outcome. It is never
      // thrown at the caller and never replaces the admission error.
      outcome = 'threw';
    }
    entry.busy = false;
    if (outcome === 'released') {
      this.#failedAdmissions.delete(leaseId);
      this._releaseRecord(entry.record);
    } else {
      entry.lastOutcome = outcome;
    }
    return { outcome };
  }

  _reconcileFailedAdmissions({ drain }) {
    let progressed = false;
    for (const entry of [...this.#failedAdmissions.values()]) {
      const result = this._retryFailedAdmission(entry);
      // A stale entry was reconciled by a nested pass and a busy entry
      // belongs to another pass -- neither is re-attempted here, and neither
      // contributes a row of its own.
      if (result.outcome === 'released') progressed = true;
    }
    this._syncFailedAdmissionBackstop();
    // The summary is computed from the LIVE map after the pass, so
    // rows reconciled (by this pass or a nested one) are never copied forward.
    const pending = this._failedAdmissionSummary();
    // A pass that made real progress hands its slots to the queued work
    // even while unrelated entries keep refusing.
    if (drain && (progressed || pending.length === 0)) this._drain();
    return pending.length === 0 ? { ok: true, pending: [] } : { ok: false, pending };
  }

  // The entry AND its process-lifetime backstop exist before the first
  // cleanup call for that admission. Returns the entry so the caller can attempt
  // THAT entry alone.
  _retainFailedAdmission(record, brokerLease) {
    const entry = {
      record, brokerLease, attempts: 0, lastOutcome: null, busy: false,
    };
    this.#failedAdmissions.set(record.leaseId, entry);
    this._syncFailedAdmissionBackstop();
    return entry;
  }

  // The ONE shared eligibility rule over the two existing private
  // collections -- never a second registry and never a public view.
  #hasCleanupDebt() {
    return this.#failedAdmissions.size > 0 || this.#failedReleases.size > 0;
  }

  // Node runs any user-installed `newListener` / `removeListener` observer
  // SYNCHRONOUSLY inside `process.on` / `process.removeListener`, and such an observer can throw.
  // A throw from that observation must NEVER escape the caller's requested release, so every
  // exit-hook mutation funnels through this ONE central guarded boundary: the observation failure
  // is contained (the caller still gets its ordinary positive/negative receipt), the scheduler's
  // own published-reference / `installing`-flag bookkeeping is unchanged, the thrown value is
  // never captured or re-emitted, and no new exit-code mutation is introduced. `false` means the
  // registration did not attach -- Node emits `newListener` BEFORE attaching -- which is treated
  // exactly like an interrupted install and repaired by the SINGLE bounded recheck in
  // `#retryFailedRelease` while its entry is still busy.
  //
  // An observer that persistently throws before attachment can prevent registration. Unfinished
  // debt stays owned; a failed registration must never be reported as an attached backstop.
  #withContainedObserver(mutate) {
    try {
      mutate();
      return true;
    } catch {
      return false;
    }
  }

  // Exactly ONE scheduler-owned process exit callback, shared
  // by BOTH collections -- installed while EITHER map has a pending entry (it
  // strongly retains this owner) and removed as soon as both are empty. The
  // callback is a final SYNCHRONOUS attempt that never drains the queue, never
  // starts queued work and never calls a returned public release closure; each
  // collection is attempted even when the other one stays unresolved. If claims
  // remain it prints the fixed per-category tag with the pending count and the
  // locally generated lease IDs only -- never a cleanup exception text -- and
  // turns an otherwise-zero exit into the existing infrastructure code,
  // preserving any nonzero code. This is not SIGKILL/crash durability.
  //
  // The registration lifecycle mirrors the owner's own pattern: the EXACT reference is
  // published BEFORE `process.on` because Node emits `newListener` synchronously before attaching,
  // `#failedReleaseBackstopInstalling` separates "an install is in flight" from "there is eligible
  // debt" and suppresses a nested removal of a not-yet-attached callback, and the `finally`
  // re-checks live eligibility so neither an interrupted registration nor a nested recovery that
  // already healed the debt can leave a callback -- or a false installed reference -- behind.
  _syncFailedAdmissionBackstop() {
    if (!this.#hasCleanupDebt()) {
      if (this.#failedReleaseBackstopInstalling === true) return;
      // Capture the published reference and CLEAR it BEFORE the callout: `process.removeListener`
      // emits `removeListener` synchronously, and a nested recovery inside that window must be free
      // to publish a REPLACEMENT that this removal never clobbers.
      const published = this.#failedAdmissionBackstop;
      if (!published) return;
      this.#failedAdmissionBackstop = null;
      this.#withContainedObserver(() => process.removeListener('exit', published));
      return;
    }
    if (this.#failedAdmissionBackstop || this.#failedReleaseBackstopInstalling === true) return;
    const listener = () => {
      // The no-drain depth covers this ENTIRE callback -- both collections, their
      // summary sync and the diagnostic writes below. A reentrant public recovery, lease closure or
      // fresh acquisition reached from inside it may still make progress and settle its own
      // accounting, but `_drain()` refuses to start queued work while the depth is non-zero, and
      // the `finally` restores the depth on every path including the early return.
      this.#exitRecoveryDepth += 1;
      try {
        // Both separate collections, bounded and synchronous, with no new work: a still-refusing
        // category never hides the other one.
        this._reconcileFailedAdmissions({ drain: false });
        this.#reconcileFailedReleases({ drain: false });
        if (!this.#hasCleanupDebt()) return;
        // The status is settled BEFORE the diagnostic is attempted, using a numeric
        // comparison (a string '0' is a real Node exit-code value), so a reporting failure below
        // cannot change the code the contract promises.
        if (Number(process.exitCode || 0) === 0) process.exitCode = ADMISSION_EXIT_CODE;
        // Synchronous, fixed tags + pending count + locally generated lease IDs only -- never a
        // cleanup exception text, argv or env. The pre-existing admission line keeps its shape.
        if (this.#failedAdmissions.size > 0) {
          this.#writeExitDiagnostic(`[failed-admission] count=${this.#failedAdmissions.size} unresolved: ${[...this.#failedAdmissions.keys()].join(',')}\n`);
        }
        if (this.#failedReleases.size > 0) {
          this.#writeExitDiagnostic(`[failed-release] count=${this.#failedReleases.size} unresolved: ${[...this.#failedReleases.keys()].join(',')}\n`);
        }
      } finally {
        this.#exitRecoveryDepth -= 1;
      }
    };
    this.#failedAdmissionBackstop = listener;
    this.#failedReleaseBackstopInstalling = true;
    let attached = false;
    try {
      attached = this.#withContainedObserver(() => process.on('exit', listener));
    } finally {
      this.#failedReleaseBackstopInstalling = false;
      // Reconcile the two states once the registration call has returned: a nested recovery that
      // already healed the debt (or an interrupted registration) must not leave this callback
      // attached, and OUR reference is dropped only while it still names this exact function.
      if (!attached || !this.#hasCleanupDebt()) {
        if (this.#failedAdmissionBackstop === listener) this.#failedAdmissionBackstop = null;
        this.#withContainedObserver(() => process.removeListener('exit', listener));
      }
    }
  }

  // Best-effort clone of the pre-existing exit report: the status above is already
  // settled, so a refusing or closed fd 2 changes nothing, nothing is rethrown, no
  // raw error is emitted and no asynchronous work starts.
  #writeExitDiagnostic(line) {
    try {
      fs.writeSync(2, line);
    } catch {
      // Reporting only: the exit status was settled before this attempt.
    }
  }

  // The pending summary is data-only -- no broker handle, callback, raw
  // cleanup Error, argv or env.
  _failedAdmissionSummary() {
    return [...this.#failedAdmissions.values()].map((entry) => ({
      leaseId: entry.record.leaseId,
      attempts: entry.attempts,
      lastOutcome: entry.busy ? 'busy' : (entry.lastOutcome || 'refused'),
    }));
  }

  // The public, synchronous, non-throwing release-recovery
  // primitive: ONE attempt per LIVE non-busy pending entry, then one summary
  // recomputed from the live map. Queued work is woken ONCE after real progress.
  // It never acquires a replacement claim and never calls a public release
  // closure (the exit path uses the private primitive with drain:false).
  retryFailedReleases() {
    return this.#reconcileFailedReleases({ drain: true });
  }

  // The public closure allocates and PUBLISHES the ONE entry object to
  // itself before this retention callout, so a synchronous reentry here (newListener, broker
  // callout) can never allocate a second object or leave the closure holding one the live map does
  // not have. The entry AND its process-lifetime backstop exist before the first fallible raw
  // access, so an unreadable or throwing `release` property is retained exactly like a refusal.
  #retainFailedRelease(entry) {
    this.#failedReleases.set(entry.record.leaseId, entry);
    this._syncFailedAdmissionBackstop();
    return entry;
  }

  // ONE release attempt on ONE entry, with the live-map identity guard checked
  // BEFORE any mutation and again after the raw call returns: an entry object a
  // nested pass already reconciled is a pure no-op, so a claim is never released
  // twice and its local accounting is never removed twice.
  //   -> 'stale'    already gone from the live map
  //   -> 'busy'     another pass owns this attempt (no raw call, no increment)
  //   -> 'released' the raw cleanup positively completed; accounting removed once
  //   -> 'refused'  the raw cleanup returned an explicit false
  //   -> 'threw'    the raw property access or the call threw (any value, falsy
  //                 included); the thrown value itself is never captured
  // The attempt counter moves exactly once, immediately BEFORE the ONE raw call.
  // A positive completion releases the local record once and drains once, and only
  // when the caller asked for it; a negative outcome keeps entry and accounting.
  #retryFailedRelease(entry, { drain = true } = {}) {
    const leaseId = entry.record.leaseId;
    if (this.#failedReleases.get(leaseId) !== entry) return 'stale';
    if (entry.busy) return 'busy';
    entry.busy = true;
    entry.attempts += 1;
    try {
      let outcome;
      try {
        // The whole property access AND the call sit inside this catch: a throwing
        // (or unreadable) `release` property is the same retained negative outcome as
        // a throwing call. Only the legacy convention is read from the result -- an
        // explicit `false` is a refusal, anything else is a positive completion.
        outcome = entry.brokerLease.release() === false ? 'refused' : 'released';
      } catch {
        outcome = 'threw';
      }
      if (outcome !== 'released') {
        if (this.#failedReleases.get(leaseId) === entry) {
          entry.lastOutcome = outcome;
          // ONE bounded backstop recheck AFTER the negative outcome, while this entry
          // is STILL busy. The retention-time registration may have been aborted by a synchronous
          // observer exception (`newListener` fires before the attach); this pass repairs it, and
          // keeping `busy` true means a nested reconciliation reached from that callout can never
          // re-attempt THIS raw claim. The recheck performs exit-hook bookkeeping ONLY -- it never
          // calls the raw release and never starts queued work.
          this._syncFailedAdmissionBackstop();
        }
        return outcome;
      }
      // Re-checked against the LIVE map after the raw call (and any reentrant
      // callback it ran) before this completion is allowed to mutate anything.
      if (this.#failedReleases.get(leaseId) === entry) {
        entry.completed = true;
        this.#failedReleases.delete(leaseId);
        this.#completeLocalRelease(entry.record);
        this._syncFailedAdmissionBackstop();
        if (drain) this._drain();
      }
      return outcome;
    } finally {
      // The latch is released LAST -- after the raw call AND after the bounded
      // backstop recheck -- so a one-shot observer whose aborted registration is repaired by that
      // recheck can never see this same entry as eligible for a second raw attempt.
      entry.busy = false;
    }
  }

  // The batch reconciliation: a snapshot pass over the live pending entries with
  // live/busy protection, one real attempt each, then a summary recomputed from
  // the live map (rows reconciled by this pass or by a nested one are never copied
  // forward). A normal public pass drains ONCE after real progress; the process
  // exit pass never drains and never starts queued work.
  #reconcileFailedReleases({ drain }) {
    let progressed = false;
    for (const entry of [...this.#failedReleases.values()]) {
      if (this.#retryFailedRelease(entry, { drain: false }) === 'released') progressed = true;
    }
    this._syncFailedAdmissionBackstop();
    if (drain && progressed) this._drain();
    // The summary is read from the LIVE map AFTER the normal drain callout, so a
    // drain-side reentry that healed the last entry is reflected in this return value instead of a
    // stale pre-drain snapshot (a caller must never be told a claim is pending when it is not).
    const pending = this.#failedReleaseSummary();
    return pending.length === 0 ? { ok: true, pending: [] } : { ok: false, pending };
  }

  // Data-only -- no broker handle, callback, raw Error, argv or env.
  #failedReleaseSummary() {
    return [...this.#failedReleases.values()].map((entry) => ({
      leaseId: entry.record.leaseId,
      attempts: entry.attempts,
      lastOutcome: entry.busy || entry.waiting === true ? 'busy' : (entry.lastOutcome || 'refused'),
    }));
  }

  // Reserves in-process state (tokens/resourceCounts/an active-map entry, so
  // maxConcurrent bounds concurrent BROKER WAITS too -- "maxConcurrent remains
  // an upper bound on in-flight leases"), then -- when
  // slotBroker is set -- awaits the host-wide grant before resolving the
  // caller's promise. Declared async but, with no broker, never reaches an
  // `await`: its synchronous prefix (through request.resolve()) runs in the
  // same tick as _drain's call, so the no-broker behaviour is byte-for-byte
  // what _drain used to do inline ("slotBroker === null keeps today's
  // behaviour exactly").
  // Controller review: the whole body runs inside one try/catch --
  // any unexpected throw (not just the broker-acquire rejection this already
  // handled) unwinds the in-process reservation and rejects the request
  // instead of leaving a permanently "active" phantom lease that counts
  // against maxConcurrent forever.
  // `brokerLease` is hoisted above the try so the catch
  // below can release it -- previously it was declared INSIDE the try, so an
  // unexpected throw AFTER the broker grant (e.g. during port bookkeeping)
  // would leak that broker slot forever (never released, never reaped by
  // anyone since this instance's owner pid is still alive).
  async _finalize(request, record) {
    let brokerLease = null;
    try {
      if (this.slotBroker) {
        brokerLease = await this.slotBroker.acquire({
          phase: request.id,
          exclusive: this._brokerExclusiveFor(request.resources),
          signal: request.signal,
          // Every broker acquire now states
          // whether it bears a port, derived from the SAME resources/
          // portCount this scheduler already has -- an un-derived `ports`
          // used to default to true (port-bearing) inside the broker, which
          // kept every test-file lease (pure/filesystem included) clamped to
          // MAX_PORT_SLOTS=15 and was the exact shape of the "admission
          // exceeded 120000ms" failures.
          resource: { ...(request.resource || {}), ports: this._bearsPort(request.resources, request.portCount) },
        });
        if (request.portCount) {
          const ports = [];
          for (let port = brokerLease.ports.start; port <= brokerLease.ports.end && ports.length < request.portCount; port += 1) {
            if (!this.heldPorts.has(port) && !this.excludedPorts.has(port)) ports.push(port);
          }
          if (ports.length !== request.portCount) throw new Error('requested port set excludes the broker reservation range');
          for (const port of ports) this.heldPorts.add(port);
          record.ports = ports;
        }
      }
      record.acquiredAt = new Date().toISOString();
      let released = false;
      const logicalWaiter = brokerLease ? getLogicalReleaseWaiter(brokerLease) : null;
      // This successful handoff owns ONE release entry, shared
      // with the returned closure and both retry paths. It is registered only when
      // the caller really requests the release, and ALWAYS before the first
      // fallible raw access below.
      let releaseEntry = null;
      const ensureReleaseEntry = () => {
        if (!releaseEntry) {
          releaseEntry = {
            record, brokerLease, busy: false, waiting: false, completed: false, attempts: 0, lastOutcome: null,
          };
          this.#retainFailedRelease(releaseEntry);
        }
        return releaseEntry;
      };
      const release = () => {
        if (released) return { ok: true, alreadyReleased: true, leaseId: record.leaseId };
        // Explicit no-broker fast path: there is no physical claim to release, so
        // the ordinary local accounting completes exactly as before -- no entry, no
        // backstop, and never a `.release` read of a null lease.
        if (!brokerLease) {
          released = true;
          this.#completeLocalRelease(record);
          // Correctness only needs "released after reap": always hand the slot back to the directory
          // here -- the optional "keep it for the next queued lease" optimisation
          // is not implemented.
          this._drain();
          return { ok: true, alreadyReleased: false, leaseId: record.leaseId };
        }
        // Allocate and PUBLISH this closure's ONE entry object BEFORE the retention
        // callout, so a synchronous reentry through it (Node's `newListener`, a broker callout)
        // sees the same object instead of allocating a second one. The entry (and the shared
        // process-lifetime backstop) still exist before the first fallible raw access, so an
        // unreadable or throwing `release` property is retained exactly like a refusal.
        ensureReleaseEntry();
        // A nested call during that retention -- or any other path (batch retry, exit pass) -- may
        // already have healed this very entry: the local accounting is back, so this is a no-op
        // positive receipt rather than a second release attempt.
        if (releaseEntry.completed) {
          released = true;
          return { ok: true, alreadyReleased: true, leaseId: record.leaseId };
        }
        // The raw property access and call live inside the private primitive's
        // catch; a negative outcome keeps the entry AND this loan's accounting.
        if (this.#retryFailedRelease(releaseEntry, { drain: true }) !== 'released') {
          return { ok: false, retryable: true, leaseId: record.leaseId };
        }
        released = true;
        return { ok: true, alreadyReleased: false, leaseId: record.leaseId };
      };
      let schedulerWaitPromise = null;
      const waitRelease = logicalWaiter ? (options) => {
        if (schedulerWaitPromise) return schedulerWaitPromise;
        let resolveWait;
        schedulerWaitPromise = new Promise((resolve) => { resolveWait = resolve; });
        let entry = null;
        let settled = false;
        const receipt = (ok, alreadyReleased = false) => ok
          ? { ok: true, alreadyReleased, leaseId: record.leaseId }
          : { ok: false, retryable: true, leaseId: record.leaseId };
        const settle = (ok, outcome) => {
          if (settled) return;
          settled = true;
          try {
            entry = entry || ensureReleaseEntry();
            const live = this.#failedReleases.get(record.leaseId) === entry;
            if (entry.waiting) entry.waiting = false;
            if (ok !== true) {
              if (live) {
                entry.lastOutcome = outcome === 'threw' ? 'threw' : 'refused';
                this._syncFailedAdmissionBackstop();
              }
              resolveWait(receipt(false));
              return;
            }
            if (entry.completed) {
              released = true;
              resolveWait(receipt(true, true));
              return;
            }
            if (live) {
              entry.completed = true;
              this.#failedReleases.delete(record.leaseId);
              released = true;
              this.#completeLocalRelease(record);
              this._syncFailedAdmissionBackstop();
              this._drain();
              resolveWait(receipt(true, false));
              return;
            }
            resolveWait(receipt(false));
          } catch {
            if (entry && this.#failedReleases.get(record.leaseId) === entry) {
              entry.waiting = false;
              entry.lastOutcome = 'threw';
              try { this._syncFailedAdmissionBackstop(); } catch { /* receipt remains fixed and contained */ }
            }
            resolveWait(receipt(false));
          }
        };
        try {
          entry = ensureReleaseEntry();
          entry.waiting = true;
          entry.attempts += 1;
          const proof = logicalWaiter(options);
          proof.then((value) => settle(value === true, value === true ? 'released' : 'refused'), () => settle(false, 'threw'));
        } catch {
          settle(false, 'threw');
        }
        return schedulerWaitPromise;
      } : null;
      const reservationDescriptor = brokerLease?.descriptor
        || (brokerLease?.records?.length ? descriptorFromGrant({
          dir: this.slotBroker.dir, grant: { slots: [brokerLease], resource: brokerLease.resource, exclusive: brokerLease.exclusive },
          owner: brokerLease.records[0].record,
        }) : null);
      const childReservation = reservationDescriptor ? withExcludedPorts(reservationDescriptor, record.ports) : null;
      const lease = Object.freeze({
        leaseId: record.leaseId,
        id: record.id,
        resources: Object.freeze([...record.resources]),
        tokens: Object.freeze([...record.tokens]),
        ports: Object.freeze([...record.ports]),
        acquiredAt: record.acquiredAt,
        queueWaitMs: Math.max(0, Date.now() - request.queuedAt),
        resource: brokerLease?.resource || request.resource || null,
        reservationDescriptor: childReservation,
        release,
      });
      if (waitRelease) SCHEDULER_RELEASE_WAITERS.set(lease, waitRelease);
      request.resolve(lease);
    } catch (error) {
      // A POST-GRANT failure keeps its cleanup owner -- the
      // exact record + broker lease and the process-lifetime backstop exist
      // before the first cleanup call -- while the caller still sees the
      // ORIGINAL error. A PRE-GRANT rejection has no broker lease and keeps the
      // existing direct local unwind.
      if (brokerLease) {
        // Retain THIS admission with its backstop, then attempt
        // cleanup for THIS entry only. A reconcile-everything pass here would
        // re-attempt unrelated claims retained by an earlier failure, which is
        // not this admission's cleanup to perform.
        const entry = this._retainFailedAdmission(record, brokerLease);
        request.reject(error);
        this._retryFailedAdmission(entry);
        this._syncFailedAdmissionBackstop();
        if (!this.#failedAdmissions.has(record.leaseId)) this._drain();
      } else {
        this._releaseRecord(record);
        request.reject(error);
        this._drain();
      }
    }
  }

  _drain() {
    // A process exit pass never starts queued work. Every drain reached from
    // inside the exit callback -- a reentrant public recovery, a returned lease closure or a fresh
    // acquisition -- is refused here, so the exit path's no-drain contract is transitive rather
    // than per-call-site. Ordinary (non-exit) progress, accounting and both collections' cleanup
    // are untouched: the depth is non-zero only for the duration of that callback.
    if (this.#exitRecoveryDepth > 0) return;
    let progress = true;
    while (progress) {
      progress = false;
      for (let index = 0; index < this.queue.length; index += 1) {
        const request = this.queue[index];
        const allocation = this._canAcquire(request);
        if (!allocation) continue;
        this.queue.splice(index, 1);
        const leaseId = `lease-${this.nextLeaseId++}`;
        for (const token of allocation.tokens) this.heldTokens.add(token);
        for (const resource of request.resources) {
          this.resourceCounts.set(resource, (this.resourceCounts.get(resource) || 0) + 1);
        }
        if (allocation.ports) for (const port of allocation.ports) this.heldPorts.add(port);
        const record = {
          leaseId,
          id: request.id,
          resources: [...request.resources],
          tokens: allocation.tokens,
          ports: allocation.ports || [],
          acquiredAt: null,
          releasedAt: null,
        };
        this.active.set(leaseId, record);
        progress = true;
        this._finalize(request, record);
        break;
      }
    }
  }

  // The flaky ledger's `concurrency` field is the number of
  // children in flight (holding a lease) at the instant a new lease is granted --
  // read right after `acquire()` resolves, so it includes the just-granted lease.
  inFlightCount() {
    return this.active.size;
  }

  snapshot() {
    const snapshot = {
      maxConcurrent: this.maxConcurrent,
      active: [...this.active.values()].map((row) => ({ ...row, resources: [...row.resources], tokens: [...row.tokens], ports: [...row.ports] })),
      queued: this.queue.map((row) => ({ id: row.id, resources: [...row.resources], portCount: row.portCount })),
      heldPorts: [...this.heldPorts].sort((a, b) => a - b),
      resourceCounts: Object.fromEntries([...this.resourceCounts].sort(([a], [b]) => a.localeCompare(b))),
    };
    // The existing shape is unchanged unless a failed admission is still
    // pending, in which case the data-only summary is added.
    if (this.#failedAdmissions.size > 0) snapshot.failedAdmissions = this._failedAdmissionSummary();
    // Same pending-only convention for the separate successful-release
    // collection -- present while a requested release is still unresolved, and
    // never a mandatory empty field that would change a clean snapshot's shape.
    if (this.#failedReleases.size > 0) snapshot.failedReleases = this.#failedReleaseSummary();
    return snapshot;
  }
}

function getSchedulerReleaseWaiter(lease) {
  return SCHEDULER_RELEASE_WAITERS.get(lease) || null;
}

module.exports = { EXCLUSIVE_RESOURCES, TestResourceScheduler, getSchedulerReleaseWaiter };
