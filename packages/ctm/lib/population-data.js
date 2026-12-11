'use strict';

// The ACTUAL native population data producer.
//
// THE DATA FLOW, IN ONE PARAGRAPH. Every non-primary box uploads its OWN origin ONCE to the
// assignment's primary — never to a sibling, never to itself, and never as a full vector. The primary
// validates its own local home, binds its own (pool, domain, source CTM id) -> native brain id
// durably, and then maintains exactly ONE full replica feed: the default target (the assignment's
// standby, `coordinatorIds[1]`) plus any EXPLICIT offline extra recipient a verified cached row
// declares. Arbitrary enabled hubs therefore never multiply feeds: N enabled hubs still produce N
// own-origin uploads (constant bytes per box) and at most ONE full primary -> standby feed.
//
// WHAT THIS MODULE IS NOT. No timer of its own (the hosted worker already ticks it), no election, no
// automatic assignment or promotion, no full-vector fanout, no roster enumeration, no legacy
// aggregate. Every local read/write goes through an injected owner seam (`memda.requestJson` for
// brain; for conversation the three `conversationSyncVector|Changes|Apply` ops, reached through
// `deps.runOwnerAction` — the DB-owner mutation runner — and only through `db[action]` when no runner
// is injected) — never a raw DB handle and never main-thread SQL. An admission ACK is NOT data
// readiness: it only says a peer is dialable, never that a feed is complete.
//
// THE FENCES. One `generation` counter (bumped by `stop()` and by a configuration edit) and ONE
// pinned assignment digest, re-checked BEFORE every network dispatch and AGAIN after every await
// before the next local owner write — so a stop or a configuration change that lands mid-flight can
// neither write locally nor publish a late "ready". A new tick additionally DROPS the previous tick's
// own-upload proofs before its first read, so a tick that fails early can never keep the last tick's
// `ready` standing at the same digest.

const native = require('./population-data-native');
// The bounded
// outcome recorder. Every native own-upload and replica-feed result — success, refusal or fence — is
// recorded (paths `native-upload` / `native-feed`), so a feed that stopped is readable after the
// fact. Diagnostics only: no I/O, never throws, and it never changes a result.
const replicationOutcomes = require('./replication-outcomes');
// The ONE closed-set normalizer for a refusal's two facts (`status`, `brandHeader`), shared with
// the recorder so the reason ring and the replication line can never disagree about what a refusal is
// allowed to carry — and so neither can ever hold a URL, a body, a token or a header VALUE.
const { refusalFacts } = replicationOutcomes;
const { createTransport, causeOfStatus } = require('./population-data-transport');
// The readiness vocabulary + the ONE ordered check chain. Moved to its own
// module (mechanical split: no behavior change) and re-exported below, so this file's public surface —
// `READY_DETAILS`, `readyVerdict` — is identical to before the split.
const { READY_DETAILS, readyVerdict } = require('./population-readiness');
const { resolveStorageBrand } = require('@memda/shared/storage-brand');

const DOMAINS = Object.freeze(['brain', 'conversation']);
const REASON_LIMIT = 12;
const LOCAL_LIMIT = 500;

// The CACHED machine-row contract this producer reads: { instanceId, url|urls, enabled,
// hub | manifestHub }. The cached hub block is accepted ONLY in the ONE canonical manifest-block
// OBJECT shape (`lib/machine-manifest-blocks.js` #manifestHubBlock: { configured, enabled, revision,
// state, historyMode, capabilities, coordinatorIds }); a raw boolean `hub: true` opt-in is NOT
// accepted, because it would INVENT consent the subject never gave. An offline extra
// therefore requires `configured === true` and `historyMode === 'offline'` on that object; an absent,
// non-object or malformed block yields ZERO extra recipients — never a permissive fallback, never an
// enable flag, never a widened scope.

function refused(code, extra = {}) {
  return { ok: false, code: String(code), ...extra };
}

/**
 * `selfInstanceId` arrives as EITHER a string OR a `() => string` GETTER — the contract
 * lib/machine-registry.js#_selfInstanceId (and lib/population-history.js#selfIdOf,
 * lib/fleet-fsevents-watch.js#currentSelfId) already resolve, because identity is only ready after boot
 * while a tick repeats for the life of the process. Used raw, a getter becomes a FUNCTION in
 * `pinned.self`: every id check fails (`population_origin_mismatch`) and `sourceInstanceId: fn` is not
 * structured-cloneable, so the DB-owner `postMessage` throws `DataCloneError`. One resolution, here.
 */
function resolveSelfId(value) {
  if (typeof value === 'function') {
    try {
      return String(value() || '');
    } catch {
      return ''; // expected: identity is not ready yet (pre-boot) — the caller's own fallback decides
    }
  }
  return typeof value === 'string' ? value : '';
}

/** The shared producer. `deps` is MERGED, never replaced, so counters and the fence epoch survive. */
function createPopulationData(initialDeps = {}) {
  let deps = normalizeDeps(initialDeps);
  let generation = 0;
  let running = null; // the single in-flight tick, or null
  let stopped = false;
  let configEpoch = 0;
  let lastResult = null;
  // The stamp of the last tick that actually SUCCEEDED (proof freshness), separate from `lastResult`,
  // which also carries failures so a reader can see them.
  let lastSuccessAt = 0;
  const reasons = [];
  const { ownUpload, replica, counters, primaryIdentity } = _initialState();

  /**
   * The ONE mutable state record this producer is born with: the per-domain own-upload/replica proof
   * seeds, the tick counters and the primary's learned native identity. It is built ONCE, here, and every
   * helper below closes over these very objects — the state is never snapshotted and never copied, so a
   * write made through one closure is immediately visible to all the others.
   */
  function _initialState() {
    const ownUpload = {
      brain: { seq: 0, caughtUp: false, homeVerified: false, observedAt: 0 },
      conversation: { seq: 0, caughtUp: false, homeVerified: false, observedAt: 0 },
    };
    const replica = {
      brain: { complete: false, digest: null, observedAt: 0 },
      conversation: { complete: false, digest: null, observedAt: 0 },
    };
    const counters = {
      pages: 0,
      dispatch: 0,
      refused: 0,
      // `ownUploadBytes`/`replicaBytes` are ACKed application bytes: a POST is counted ONLY after the
      // peer answered 2xx with a valid body, so a refused or failed send never inflates them. The
      // transport's OWN snapshot (`.snapshot().frames|failedSends|encodedAppBytes`) is the ATTEMPT view
      // — the future central traffic counter sums attempts there, never here.
      ownUploadBytes: 0,
      // `replicaBytes` is the EXACT transport byte total of EVERY ACKed replica POST this producer has
      // sent — data pages AND the empty completion checkpoint. `replicaCheckpointBytes` is the
      // checkpoint slice of it, exposed separately so the two are never confused with a data-page count.
      replicaBytes: 0,
      replicaCheckpointBytes: 0,
      // The CURRENT number of extra offline recipients (ONE per recipient), taken from this tick's plan.
      extraOfflineReplicas: 0,
    };
    // The PRIMARY's learned native identity per domain, valid for ONE assignment digest: a configuration
    // change invalidates it, and it is only ever learned from the DURABLE binding (never a local VV).
    const primaryIdentity = { digest: null, brain: '', conversation: '' };
    return { ownUpload, replica, counters, primaryIdentity };
  }

  // The runtime THIS tick was handed (the hosted worker passes the very instance it scopes its own
  // engines with). It is per-tick only: the tick is single-flight, and the override is cleared in its
  // `finally`, so a later caller falls back to the configured facade.
  let runtimeOverride = null;

  const { _now, _reason, _facade, _context, _activePoolId, _isAdmitted, _rowFor } = _environment();

  /**
   * The producer's LIVE view of its injected environment: the tick clock, the bounded refusal-reason
   * ledger, the injected-source resolver, the per-tick runtime and its snapshot, the pool this machine
   * actually holds and the cached machine row. Every member reads `deps`/`runtimeOverride` at CALL time —
   * the group holds no copy of either, so a `configure()` or a per-tick override is seen by the very next
   * read, exactly as it was when these helpers sat inline in the factory body.
   */
  function _environment() {
    const _now = () => {
      const value = Number(typeof deps.now === 'function' ? deps.now() : Date.now());
      return Number.isFinite(value) ? Math.trunc(value) : 0;
    };

    function _reason(code, extra) {
      // A refusal's OPTIONAL facts — the peer reply's HTTP `status` and the closed `brandHeader`
      // word — are copied through the recorder's own normalizer, so this bounded ledger can never hold
      // a URL, a body, a token or a header VALUE even if a caller hands one over. An entry with no
      // facts keeps exactly the `{ code, at }` shape it always had.
      reasons.push({ code: String(code), at: _now(), ...refusalFacts(extra) });
      while (reasons.length > REASON_LIMIT) reasons.shift();
    }

    /**
     * Resolve ONE injected source, which may be the module itself or a lazy accessor (production passes
     * accessors so nothing is required or evaluated before it is needed). A throwing or missing source
     * reads as `null` — the callers below then fail closed by name.
     */
    function _facade(name) {
      const source = deps[name];
      try {
        return typeof source === 'function' ? (source() || null) : (source || null);
      } catch {
        return null;
      }
    }

    function _context() {
      const runtime = runtimeOverride || _facade('runtime');
      const snapshot = runtime && typeof runtime.snapshot === 'function' ? runtime.snapshot() : null;
      return { runtime, snapshot };
    }

    /** The pool this machine actually holds right now, from the cached configuration facade. */
    function _activePoolId() {
      const configuration = _facade('configuration');
      if (!configuration || typeof configuration.activePoolId !== 'function') return '';
      try { return String(configuration.activePoolId() || ''); } catch { return ''; }
    }

    function _isAdmitted(peerId) {
      const runtime = runtimeOverride || _facade('runtime');
      if (!runtime || typeof runtime.isAdmittedPeer !== 'function') return false;
      try { return runtime.isAdmittedPeer(peerId) === true; } catch { return false; }
    }

    function _rowFor(peerId) {
      const reader = deps.machineRow;
      if (typeof reader !== 'function') return null;
      // The reader is handed this producer's OWN db — the registry finds NO row without
      // one (see `defaultMachineRow`), which starved every consumer here. An injected `machineRow`
      // that ignores the second argument is unaffected.
      try { return reader(peerId, deps.db) || null; } catch { return null; } // expected: an unreadable row is not a recipient
    }

    return { _now, _reason, _facade, _context, _activePoolId, _isAdmitted, _rowFor };
  }

  const { _homeFence, _permission, _dialableRow, _fence, _transport, _beforeDispatch } = _guards();

  /**
   * Hand a peer's revision-fencing answer to the runtime. A note is a step-down
   * SIGNAL, never a decision this tick makes, so it is awaited only for determinism and its failure
   * is swallowed — the tick's own refusal is what the caller sees, unchanged.
   */
  async function _noteRefusal(outcome, from) {
    const code = String((outcome && outcome.code) || '');
    if (code !== 'population_moved' && code !== 'population_assignment_newer') return null;
    const runtime = _context().runtime;
    if (!runtime || typeof runtime.noteRefusal !== 'function') return null;
    const moved = outcome.movedTo && typeof outcome.movedTo === 'object' ? outcome.movedTo : {};
    const revision = Number.isSafeInteger(moved.assignmentRevision)
      ? moved.assignmentRevision
      : (Number.isSafeInteger(outcome.newerRevision) ? outcome.newerRevision : null);
    try {
      return await runtime.noteRefusal({
        code,
        primaryInstanceId: typeof moved.primaryInstanceId === 'string' ? moved.primaryInstanceId : '',
        assignmentRevision: revision,
        from,
      });
    } catch {
      return null; // expected: a note failure never fails the tick
    }
  }

  /**
   * The FENCE group: the responsibility fence, the permission to dial or write, the dialable-row check,
   * the epoch/digest fence and the transport (with its own pre-dial permission predicate) the tick
   * hands its pinned epoch to. Every member reads the LIVE generation, `stopped`, `deps` and the
   * runtime snapshot — no epoch, digest or dependency is snapshotted here.
   */
  function _guards() {
    /**
     * The strict responsibility fence: this box must hold a valid assignment AND the
     * pool's `memory-home` responsibility must name the assignment's PRIMARY. A missing or different
     * home is a NAMED refusal with ZERO heavy traffic — never an automatic assignment, never an
     * election, and never a self-claim that erases an existing marker.
     */
    function _homeFence(primary) {
      const hubRole = _facade('hubRole');
      if (!hubRole || typeof hubRole.currentMachineResponsibilities !== 'function') {
        return refused('population_setup_required');
      }
      let map = null;
      try { map = hubRole.currentMachineResponsibilities(); } catch { map = null; }
      const home = map && typeof map === 'object' && !Array.isArray(map) ? map['memory-home'] : null;
      if (!home || !home.assigneeInstanceId) return refused('population_setup_required');
      if (home.assigneeInstanceId !== primary) return refused('memory_home_migration_required');
      return { ok: true, home };
    }

    /**
     * The permission to dial or to write, re-checked IMMEDIATELY before EVERY dispatch and again after
     * EVERY await: this tick is still the current generation and digest, this box is not stopped,
     * and the primary is STILL acknowledged by the live runtime and STILL a verified enabled row. A
     * revocation that lands while a request is in flight therefore stops the next dispatch — a deferred
     * GET whose ACK was revoked must produce ZERO claim and ZERO upload.
     */
    function _permission(pinned, primary) {
      const fence = _fence(pinned);
      if (fence) return fence;
      if (!_acknowledged(_context().snapshot, primary)) return 'population_primary_ack_required';
      if (!_dialableRow(primary)) return 'population_setup_required';
      return null;
    }

    /**
     * The cached machine row this box may actually dial for `peerId`: ENABLED, with a URL. It is the SAME
     * fact the transport re-checks at the dial itself (`resolveRowUrl` refuses a disabled row, no URL and
     * a non-origin URL), so a caller-side permission can never disagree with the request that follows it.
     */
    function _dialableRow(peerId) {
      const row = _rowFor(peerId);
      return row && row.enabled === true && row.url ? row : null;
    }

    /** One fenced await: `null` while the epoch/digest still match, else the NAMED fence refusal. */
    function _fence(pinned) {
      if (stopped || generation !== pinned.generation) return 'population_cancelled';
      let current = null;
      try { current = _context().snapshot; } catch { current = null; }
      return current && current.configured === true && current.assignmentDigest === pinned.digest
        ? null
        : 'population_configuration_changed';
    }

    function _transport(pinned, plan) {
      return createTransport({
        fetchImpl: deps.fetchImpl,
        peerHeadersFor: deps.peerHeadersFor,
        selfInstanceId: pinned.self,
        storageBrand: deps.storageBrand,
        runBulk: typeof deps.runBulk === 'function' ? deps.runBulk : null,
        // The permission to send, handed over so the transport can re-take it at the LAST
        // possible moment — see `_beforeDispatch`. UNOWNED SEAM, REPORTED: the transport does not consume
        // this callback yet. The intended call site is INSIDE the transport's own send, i.e. AFTER the
        // shared bulk budget has admitted the page and BEFORE `fetchImpl`, for a GET (a control/vector
        // read or the closing checkpoint) exactly as for an apply POST — a page can wait in that queue for
        // an unbounded time, and the permission read at the call site expires while it waits.
        beforeDispatch: _beforeDispatch(pinned, plan),
      });
    }

    /**
     * The producer's own pre-dial permission, closed over THIS tick's pinned epoch/digest and plan. It is
     * a pure predicate: it receives the transport's own `{peerId, scope, domain, method}` identity — never
     * a URL, a path or a body — and answers `{ok:true}` or a NAMED refusal. It never returns, keeps or
     * copies a payload: route, request identity and body stay the transport's sole authority.
     *
     * `method` is deliberately NOT part of the verdict: a revoked acknowledgement or a stopped producer
     * must stop a GET/checkpoint exactly as it stops an apply POST.
     *
     *   * `own-origin` — this box writes only to the assignment's primary, and only while that primary is
     *     STILL acknowledged by the live runtime AND is STILL an enabled, registered row.
     *   * `replica`   — the primary feeds only a target the RUNTIME currently admits (the coordinator role
     *     is that admission's own rule, never re-derived here) that is STILL an enabled row.
     *   * anything else — refused: both vocabularies are closed, and a scope is never guessed.
     */
    function _beforeDispatch(pinned, plan) {
      return function beforeDispatch({ peerId, scope, domain } = {}) {
        const fence = _fence(pinned);
        if (fence) return { ok: false, code: fence };
        const home = _homeFence(plan.primary);
        if (!home.ok) return { ok: false, code: home.code };
        if (!DOMAINS.includes(domain)) return { ok: false, code: 'population_domain_invalid' };
        if (scope === 'own-origin') {
          const denied = _permission(pinned, peerId);
          return denied ? { ok: false, code: denied } : { ok: true };
        }
        if (scope === 'replica') {
          if (_isAdmitted(peerId) !== true) return { ok: false, code: 'population_not_admitted' };
          if (!_dialableRow(peerId)) return { ok: false, code: 'population_setup_required' };
          return { ok: true };
        }
        return { ok: false, code: 'population_scope_invalid' };
      };
    }

    return { _homeFence, _permission, _dialableRow, _fence, _transport, _beforeDispatch };
  }

  const { _localVector, _localOwnChanges, _localFullChanges, _localApply } = _localSource();

  /**
   * The LOCAL data source for one domain: the hub's own Memda, or the CTM owner proxy actions.
   *
   * Two distinct reads are NEVER conflated: the OWN-ORIGIN read (this box's own rows only, used
   * to learn the own origin and to upload it) and the FULL feed read (every origin this box holds, used
   * ONLY by the primary's replica feed to its standby/offline target). A local write is either the
   * sticky home claim (a brain-side HEADER) or nothing at all.
   *
   * Each method reads `deps`/`_facade` LIVE, at call time, exactly as it did inlined — the group holds no
   * copy of a dependency and no copy of the facade it resolves.
   */
  function _localSource() {
    function _localVector(domain, { includeMembership } = {}) {
      if (domain === 'brain') {
        const memda = _facade('memda');
        return _memdaRequest(
          memda,
          `${native.LOCAL_MEMDA_PATHS.vector}?scope=local-origin${includeMembership ? '&includeMembership=1' : ''}`,
          { method: 'GET' },
        );
      }
      return _ownerRequest(deps.db, 'conversationSyncVector', [{ scope: 'local-origin' }], deps.runOwnerAction);
    }

    /** This box's OWN origin only (the own-origin upload reads exactly its own rows). */
    function _localOwnChanges(domain, { since, limit }) {
      if (domain === 'brain') {
        return _memdaRequest(_facade('memda'), native.LOCAL_MEMDA_PATHS.changes, { method: 'POST', body: { scope: 'local-origin', since, limit } });
      }
      return _ownerRequest(deps.db, 'conversationSyncChanges', [{ scope: 'local-origin', since, limit }], deps.runOwnerAction);
    }

    /**
     * EVERY origin this box holds — the primary's replica feed. Deliberately UNSCOPED: a scoped read
     * would forward only the primary's own origin and silently drop the rows it already holds from its
     * leaves, which is exactly the data a standby exists to carry.
     */
    function _localFullChanges(domain, { since, limit }) {
      if (domain === 'brain') {
        return _memdaRequest(_facade('memda'), native.LOCAL_MEMDA_PATHS.changes, { method: 'POST', body: { since, limit } });
      }
      return _ownerRequest(deps.db, 'conversationSyncChanges', [{ since, limit }], deps.runOwnerAction);
    }

    /**
     * One local write. The sticky home claim is the brain-side HTTP HEADER `X-CTM-Memory-Sync-Home`
     * The Memda apply route reads it from the raw request headers and ignores a body field,
     * so a body-only claim would be a silent no-op.
     */
    function _localApply(domain, body, { homeClaim } = {}) {
      if (domain === 'brain') {
        const headers = native.isUsableBrainId(homeClaim) ? { 'X-CTM-Memory-Sync-Home': homeClaim } : {};
        return _memdaRequest(_facade('memda'), native.LOCAL_MEMDA_PATHS.apply, { method: 'POST', body, headers });
      }
      return _ownerRequest(deps.db, 'conversationSyncApply', [body], deps.runOwnerAction);
    }

    return { _localVector, _localOwnChanges, _localFullChanges, _localApply };
  }

  /**
   * The ORIGIN a page of this domain is declared under, in the identity space that domain's protocol
   * uses: the brain home id for the memory domain, and the authenticated CTM machine id for CTM
   * conversation data (whose receive-side rule is `declared === authenticated caller`).
   */
  function _ownOriginId(domain, localJson, pinned) {
    const declared = localJson && typeof localJson.instanceId === 'string' ? localJson.instanceId : '';
    if (domain === 'conversation') {
      if (!native.isValidCtmId(pinned.self)) return '';
      if (declared && declared !== pinned.self) return '';
      return pinned.self;
    }
    return native.isUsableBrainId(declared) ? declared : '';
  }

  /**
   * The own-origin upload. The cursor is the TARGET's own-key sequence read from the primary
   * THIS round — never this box's local VV and never a cached ACK: a primary that lost or reverted its
   * data must have the actual missing rows resent, and a local VV would silently skip them.
   */
  async function _ownUpload({ pinned, transport, domain, row, localJson, remoteJson, primary }) {
    const ownOriginId = _ownOriginId(domain, localJson, pinned);
    if (!ownOriginId) return refused('population_origin_mismatch', { domain });
    const targetVector = native.isPlainObject(remoteJson && remoteJson.vector) ? { ...remoteJson.vector } : {};
    if (Object.keys(targetVector).some((key) => key !== ownOriginId)) {
      return refused('population_response_invalid', { domain, reason: 'foreign_key' });
    }
    let cursor = { [ownOriginId]: Number.isSafeInteger(targetVector[ownOriginId]) ? targetVector[ownOriginId] : 0 };
    let applied = 0;
    let pages = 0;
    let oversized = 0;
    for (let page = 0; page < native.MAX_PAGES; page += 1) {
      const before = _fence(pinned);
      if (before) return refused(before, { domain, pages, applied });
      const changes = await _localOwnChanges(domain, { since: cursor, limit: LOCAL_LIMIT });
      if (!changes.ok) return refused(changes.code || 'population_local_unavailable', { domain, pages, applied });
      const entries = Array.isArray(changes.json && changes.json.entries) ? changes.json.entries : [];
      const inspection = native.inspectOwnOriginPage(entries, ownOriginId);
      if (!inspection.ok) return refused(inspection.code, { domain, pages, applied, whole: true });
      if (!entries.length) {
        // Nothing outstanding for the TARGET's own key: a proof of THIS digest, never a cached one.
        ownUpload[domain] = { ...ownUpload[domain], ownOriginId, cursor, caughtUp: true, digest: pinned.digest, observedAt: _now() };
        return { ok: true, domain, pages, applied, oversized, cursor, ownOriginId, caughtUp: true };
      }
      const planned = native.planPages({
        entries,
        // The apply BODY is anchored on the domain's ORIGIN identity: the authenticated CTM identity
        // travels in the request headers, never as a guessed body field.
        encode: (list) => JSON.stringify(native.ownUploadBody({ originInstanceId: ownOriginId, entries: list, assignmentDigest: pinned.digest })),
      });
      if (!planned.ok) return refused(planned.code, { domain, pages, applied });
      let advanced = false;
      for (const built of planned.pages) {
        // The permission is re-checked immediately before EVERY outgoing page — an ACK revoked or a
        // row disabled mid-round stops the next dial instead of being read as permission.
        const permitted = primary ? _permission(pinned, primary) : _fence(pinned);
        if (permitted) return refused(permitted, { domain, pages, applied });
        const body = native.ownUploadBody({ originInstanceId: ownOriginId, entries: built.entries, assignmentDigest: pinned.digest });
        counters.pages += 1;
        counters.dispatch += 1;
        const ack = await transport.postApply({
          row, domain, scope: 'own-origin', body, assignmentDigest: pinned.digest, assignmentRevision: pinned.revision,
        });
        const fenceAfter = _fence(pinned);
        if (fenceAfter) return refused(fenceAfter, { domain, pages, applied });
        if (!ack.ok) {
          counters.refused += 1;
          await _noteRefusal(ack, row.instanceId);
          // The apply page's own refusal carries the transport's closed cause forward.
          return refused(ack.code, { domain, pages, applied, bytes: built.bytes, cause: _refusalCause(ack) });
        }
        // The TRANSPORT's exact encoded length is what the counters and the bulk budget saw.
        const actualBytes = Number.isSafeInteger(ack.bytes) ? ack.bytes : built.bytes;
        counters.ownUploadBytes += actualBytes;
        if (actualBytes > native.PAGE_BYTES) oversized += 1;
        const advance = native.advanceCursor({ cursor, ownOriginId, ackVector: ack.json && ack.json.vector });
        if (!advance.ok) return refused(advance.code, { domain, pages, applied });
        cursor = advance.cursor;
        applied += built.count;
        pages += 1;
        // Progress is the ACK's own advance, but `caughtUp` additionally requires this page to be
        // COVERED: a lagging ACK moves the cursor (so nothing is lost) yet never reads as caught up.
        advanced = native.ownAckCoversPage({ ackVector: ack.json && ack.json.vector, ownOriginId, sentEntries: built.entries });
      }
      const drained = planned.more !== true && (changes.json && changes.json.more !== true);
      ownUpload[domain] = { ...ownUpload[domain], ownOriginId, cursor, caughtUp: drained && advanced, digest: pinned.digest, observedAt: _now() };
      if (drained) return { ok: true, domain, pages, applied, oversized, cursor, ownOriginId, caughtUp: advanced, stalled: !advanced };
      if (!advanced) {
        // No ACK progress: nothing was skipped and nothing is claimed ready; the next tick retries from
        // the SAME cursor, because the cursor only ever moves on a validated ACK.
        return { ok: true, domain, pages, applied, oversized, cursor, ownOriginId, caughtUp: false, stalled: true };
      }
    }
    return { ok: true, domain, pages, applied, oversized, cursor, ownOriginId, caughtUp: false, more: true };
  }

  /**
   * The primary's ONE replica feed. Reads EVERY local origin (full feed) since the TARGET's
   * own full VV, keeps each entry's ORIGINAL `origin`, and marks `populationMore` from this node's
   * ACTUAL paging state — never a constant. The cursor moves ONLY on the target's ACK, and the round
   * ends with ONE empty checkpoint page (`populationMore:false`) so the receiver can mark the feed
   * complete for this digest even when the primary was already caught up.
   */
  async function _replicaFeed({ pinned, transport, domain, targetRow, primaryNativeId, standby }) {
    const target = targetRow.instanceId;
    const entryFence = _fence(pinned);
    if (entryFence) return refused(entryFence, { domain, target });
    // The PRIMARY consults its own incoming-interest admission for a replica target (a leaf must not
    // receive a full feed); this is the one direction where that map is non-empty.
    if (!_isAdmitted(target)) return refused('population_not_admitted', { domain, target });
    const vector = await transport.getVector({
      row: targetRow, domain, scope: 'replica',
      query: domain === 'brain' ? { includeMembership: true } : {},
      assignmentDigest: pinned.digest, assignmentRevision: pinned.revision,
    });
    if (!vector.ok) {
      counters.refused += 1;
      await _noteRefusal(vector, target);
      // The feed's control read was refused — carry the transport's closed cause forward.
      return refused(vector.code, { domain, target, cause: _refusalCause(vector) });
    }
    const targetNativeId = vector.json && typeof vector.json.instanceId === 'string' ? vector.json.instanceId : '';
    if (!native.isUsableBrainId(targetNativeId)) return refused('population_target_invalid', { domain, target });
    if (domain === 'brain') {
      const membership = native.inspectMembership({ membership: vector.json && vector.json.membership, expectedHomeId: primaryNativeId });
      if (!membership.ok) return refused(membership.code, { domain, target });
    }
    let cursor = vector.json && native.isPlainObject(vector.json.vector) ? { ...vector.json.vector } : {};
    let pages = 0;
    let sent = 0;
    let truncated = false;
    for (;;) {
      if (pages >= native.MAX_PAGES) { truncated = true; break; }
      const before = _fence(pinned);
      if (before) return refused(before, { domain, target, pages });
      if (_isAdmitted(target) !== true) return refused('population_not_admitted', { domain, target, pages });
      const changes = await _localFullChanges(domain, { since: cursor, limit: LOCAL_LIMIT });
      if (!changes.ok) return refused(changes.code || 'population_local_unavailable', { domain, target, pages });
      const entries = Array.isArray(changes.json && changes.json.entries) ? changes.json.entries : [];
      if (!entries.length) break;
      // The planner's measure is a conservative SIZING input (`populationMore:true` is the larger of
      // the two spellings); the bytes that count are the transport's exact ones, reported per page.
      const planned = native.planPages({
        entries,
        encode: (list) => JSON.stringify(native.replicaBody({ sourceInstanceId: primaryNativeId, entries: list, populationMore: true })),
      });
      if (!planned.ok) return refused(planned.code, { domain, target, pages });
      let stopped = false;
      for (let index = 0; index < planned.pages.length; index += 1) {
        if (pages >= native.MAX_PAGES) { truncated = true; stopped = true; break; }
        const built = planned.pages[index];
        const fence = _fence(pinned);
        if (fence) return refused(fence, { domain, target, pages });
        // `populationMore` is TRUE whenever anything is still outstanding: a later page in this batch,
        // more changes behind it, or the page cap cutting the round short.
        const moreAfter = index < planned.pages.length - 1 || planned.more === true || (changes.json && changes.json.more === true);
        const body = native.replicaBody({ sourceInstanceId: primaryNativeId, entries: built.entries, populationMore: moreAfter });
        counters.pages += 1;
        counters.dispatch += 1;
        const ack = await transport.postApply({
          row: targetRow, domain, scope: 'replica', body, assignmentDigest: pinned.digest,
          assignmentRevision: pinned.revision,
          memoryHomeId: domain === 'brain' ? primaryNativeId : undefined,
        });
        const after = _fence(pinned);
        if (after) return refused(after, { domain, target, pages });
        if (!ack.ok) {
          counters.refused += 1;
          await _noteRefusal(ack, target);
          return refused(ack.code, { domain, target, pages });
        }
        // The transport's own encoded length is the number the counters and the budget saw.
        counters.replicaBytes += Number.isSafeInteger(ack.bytes) ? ack.bytes : built.bytes;
        // The ACK must be a well-formed, BOUNDED native vector that COVERS every entry just sent.
        // A missing key, a negative/NaN sequence, a foreign key or an oversized vector is refused
        // outright — so a dropped ACK can never move the cursor, mark the feed drained or produce a
        // `populationMore:false` checkpoint, and the next tick resends exactly the same page.
        const inspected = native.inspectFullAck({ ackVector: ack.json && ack.json.vector, sentEntries: built.entries, domain });
        if (!inspected.ok) {
          counters.refused += 1;
          return refused(inspected.code, { domain, target, pages, reason: inspected.reason || 'ack_incomplete' });
        }
        cursor = { ...ack.json.vector }; // ONLY a validated, covering ACK moves the cursor
        pages += 1;
        sent += built.count;
      }
      if (stopped) break;
      if (changes.json && changes.json.more === true) continue;
      break;
    }
    // The closing checkpoint: an EMPTY page with `populationMore:false`. It is the target's proof
    // that this feed drained for the current digest (and it is also the only page sent when the
    // primary was already caught up).
    const checkpointBody = native.replicaBody({ sourceInstanceId: primaryNativeId, entries: [], populationMore: truncated });
    counters.dispatch += 1; // the checkpoint is one more apply POST (a data-page count is `pages`)
    const checkpoint = await transport.postApply({
      row: targetRow, domain, scope: 'replica',
      body: checkpointBody,
      assignmentDigest: pinned.digest,
      assignmentRevision: pinned.revision,
      memoryHomeId: domain === 'brain' ? primaryNativeId : undefined,
    });
    if (!checkpoint.ok) {
      counters.refused += 1;
      await _noteRefusal(checkpoint, target);
      // The closing checkpoint's refusal carries the transport's closed cause forward.
      return refused(checkpoint.code, { domain, target, pages, cause: _refusalCause(checkpoint) });
    }
    // The empty checkpoint is a REAL, successful replica POST the receiver decodes, so its EXACT wire
    // bytes belong in the totals too: the counter must cover every sent page, not just the
    // non-empty data pages. The transport's own `bytes` is authoritative; the encoded fallback is only
    // for a transport fake that omits it.
    const checkpointBytes = Number.isSafeInteger(checkpoint.bytes)
      ? checkpoint.bytes
      : Buffer.byteLength(JSON.stringify(checkpointBody), 'utf8');
    counters.replicaCheckpointBytes += checkpointBytes;
    counters.replicaBytes += checkpointBytes;
    return { ok: true, domain, target, pages, entries: sent, truncated, checkpoint: true, standby: standby === target };
  }

  function tick(options = {}) {
    // A COALESCED caller joins the in-flight tick and must NOT drop the proofs again: the tick it
    // joined already dropped its own, and a second drop could race the proof that tick is about to
    // publish (see `_invalidateOwnProofs`). Only a NEW tick drops the previous tick's proofs.
    if (running) return running;
    _invalidateOwnProofs();
    const pinnedGeneration = generation;
    running = (async () => {
      runtimeOverride = _usableRuntime(options.population);
      try { return await _runTick({ ...options, generation: pinnedGeneration }); }
      finally {
        runtimeOverride = null;
        running = null;
      }
    })();
    return running;
  }

  /**
   * Drop this box's per-domain OWN proofs at
   * the START of every new tick — synchronously, before the tick's first await, with no timer, no TTL
   * and no IO.
   *
   * A proof is a statement about the tick that just ran, and `_ready` reads it LIVE, so without this a
   * tick that fails BEFORE it reaches `_ownUpload` (a refused local vector read, a pending seed, an
   * unverified home, a throwing owner read) would leave the PREVIOUS tick's `ready: true` standing at
   * the very same assignment digest — a proof nobody re-took, published while the current tick is going
   * backwards. After the drop, the current tick reads as pending until it re-proves the domain itself.
   *
   * Deliberately KEPT: the diagnostic cursor/origin and the counters (`...ownUpload[domain]`), and the
   * last ACTUAL success stamp — `observedAt` is never freshened here, so a reader can still tell when
   * data was really observed. `stop()`/`configure()` keep their own, wider invalidation.
   */
  function _invalidateOwnProofs() {
    for (const domain of DOMAINS) {
      ownUpload[domain] = { ...ownUpload[domain], caughtUp: false, homeVerified: false, digest: null };
    }
  }

  /**
   * A runtime handed in by the caller (the hosted worker passes the very instance it scopes its own
   * engines with) is used for THIS tick only — never cached, never a second source of truth.
   */
  function _usableRuntime(candidate) {
    if (!candidate || typeof candidate !== 'object') return null;
    if (typeof candidate.snapshot !== 'function' || typeof candidate.isAdmittedPeer !== 'function') return null;
    return candidate;
  }

  async function _runTick(options) {
    if (stopped) return refused('population_cancelled');
    // The existing brain-sync kill switch is honoured on the INJECTED env (the hosted worker always
    // passes it): an operator who turned the domain off keeps it off in the configured path too.
    if (options.env && !_brainSyncEnabled(options.env)) return { ok: false, declined: 'brain_sync_disabled' };
    const { snapshot: runtimeSnapshot } = _context();
    if (!runtimeSnapshot || runtimeSnapshot.configured !== true) return { ok: false, declined: 'not_configured' };
    // EITHER source may be the `() => string` getter the hosted worker is handed — resolve both,
    // so `pinned.self` below is ALWAYS a string (see `resolveSelfId`).
    const self = resolveSelfId(options.selfInstanceId) || resolveSelfId(runtimeSnapshot.self);
    const pinned = {
      generation: options.generation,
      digest: runtimeSnapshot.assignmentDigest,
      // The same pinned assignment's REVISION, threaded beside the digest to every transport
      // call so a stale send is answered with a usable "moved" reply. 0 means "no assignment yet".
      revision: Number.isSafeInteger(runtimeSnapshot.revision) ? runtimeSnapshot.revision : 0,
      self,
      // The pool this machine ACTUALLY holds comes from the cached configuration facade when the
      // runtime snapshot does not carry it — never from a created or guessed pool id.
      poolId: options.poolId || runtimeSnapshot.poolId || _activePoolId(),
    };
    const plan = native.planTargets({ snapshot: runtimeSnapshot, rowFor: _rowFor, isAdmitted: _isAdmitted });
    // The extra-offline count is the number of DISTINCT extra recipients in THIS tick's plan —
    // no recipient is counted once per domain, so N extras report N (0 for an invalid/unconfigured
    // plan). The plan is the ONE source of truth, shared with the snapshot's `extraOfflineReplicas`.
    counters.extraOfflineReplicas = plan.ok ? plan.extraOfflineReplicas.length : 0;
    if (!plan.ok) { _reason(plan.code); return refused(plan.code); }
    const homeFence = _homeFence(plan.primary);
    if (!homeFence.ok) { _reason(homeFence.code); return refused(homeFence.code); }
    const transport = _transport({ ...pinned, self }, plan);
    const results = { brain: null, conversation: null };
    const primaryNative = { brain: '', conversation: '' };

    if (plan.role === 'primary') {
      for (const domain of DOMAINS) {
        const local = await _localVector(domain, { includeMembership: domain === 'brain' });
        // Name every per-domain skip in the bounded ledger, so a copy phase that sends nothing
        // says WHY it sent nothing (`snapshot().reasons`, published by GET /api/population/status).
        // Reasons only — the skip itself, the result recorded and the control flow are unchanged.
        if (!local.ok) {
          _reason(`population_feed_skipped:${domain}:${local.code || 'population_local_unavailable'}`);
          results[domain] = refused(local.code || 'population_local_unavailable', { domain });
          continue;
        }
        const localJson = local.json || {};
        if (!_seedDone(domain, localJson)) {
          _reason(`population_feed_skipped:${domain}:seed_pending`);
          results[domain] = { ok: false, state: 'seed_pending', domain };
          continue;
        }
        const selfId = _ownOriginId(domain, localJson, pinned);
        if (!selfId) {
          _reason(`population_feed_skipped:${domain}:population_origin_mismatch`);
          results[domain] = refused('population_origin_mismatch', { domain });
          continue;
        }
        // The primary binds its OWN CTM id -> its native origin id durably BEFORE it accepts a feed
        // identity, and its own local home must be empty or exactly that id.
        const bound = await _bindSelf({ pinned, domain, selfId });
        if (!bound.ok) {
          _reason(`population_feed_skipped:${domain}:${bound.code}`);
          results[domain] = refused(bound.code, { domain });
          continue;
        }
        const membership = native.inspectMembership({ membership: localJson.membership, expectedHomeId: selfId });
        if (!membership.ok) {
          _reason(`population_feed_skipped:${domain}:${membership.code}`);
          results[domain] = refused(membership.code, { domain });
          continue;
        }
        primaryNative[domain] = selfId;
        ownUpload[domain] = { ...ownUpload[domain], ownOriginId: selfId, homeVerified: true, caughtUp: true, digest: pinned.digest, observedAt: _now() };
        results[domain] = { ok: true, domain, role: 'primary', ownOriginId: selfId };
      }
      for (const domain of DOMAINS) {
        if (!results[domain] || results[domain].ok !== true) {
          // This is NOT an admission fact — it says this domain's FIRST-loop leg refused, and
          // both peers can be admitted throughout. Name it for what it is.
          _reason(`population_feed_skipped:${domain}:primary_domain_refused`);
          continue;
        }
        const primaryId = primaryNative[domain];
        if (!native.isUsableBrainId(primaryId)) {
          _reason(`population_feed_skipped:${domain}:brain_id`);
          continue;
        }
        const feeds = [];
        for (const targetId of plan.defaultReplicaTargets) {
          const row = _rowFor(targetId);
          if (!row) {
            _reason(`population_feed_skipped:${domain}:no_row`);
            continue;
          }
          const feed = await _replicaFeed({ pinned, transport, domain, targetRow: row, primaryNativeId: primaryId, standby: true });
          // Every feed result per target, including the `population_not_admitted`
          // refusal — the decision the hub's status could not name.
          recordNativeOutcome('native-feed', targetId, domain, feed);
          feeds.push(feed);
        }
        for (const targetId of plan.extraOfflineReplicas) {
          const row = _rowFor(targetId);
          if (!row) {
            _reason(`population_feed_skipped:${domain}:no_row`);
            continue;
          }
          const feed = await _replicaFeed({ pinned, transport, domain, targetRow: row, primaryNativeId: primaryId, standby: false });
          recordNativeOutcome('native-feed', targetId, domain, feed);
          feeds.push(feed);
        }
        if (feeds.length) results[domain] = { ...results[domain], replicaFeeds: feeds };
      }
    } else {
      // ONLY a non-primary dials the primary, so only IT needs a verified, ENABLED, registered row.
      // The actual machines registry EXCLUDES this box's own id, so demanding a row for SELF would make
      // every primary refuse `population_setup_required` forever: the primary's own path needs
      // no self row and opens no self dial — it reads its LOCAL Memda and binds its own identity.
      const primaryRow = _rowFor(plan.primary);
      if (!primaryRow || primaryRow.enabled !== true || !primaryRow.url) {
        // No domain pass runs at all here, so this refusal is the ONLY place the stall
        // is nameable — recorded before the round gives up.
        const refusedSetup = refused('population_setup_required');
        recordNativeOutcome('native-upload', plan.primary, '', refusedSetup);
        _reason('population_setup_required');
        return refusedSetup;
      }
      for (const domain of DOMAINS) {
        results[domain] = await _nonPrimaryDomain({ pinned, transport, plan, domain, primaryRow });
        // The domain pass IS the own-origin upload's outcome — including a refusal taken
        // before the upload (a lost primary ACK, an unverified home, an unusable local store).
        recordNativeOutcome('native-upload', plan.primary, domain, results[domain]);
      }
    }
    lastResult = { ok: DOMAINS.every((domain) => results[domain] && results[domain].ok === true), role: plan.role, results, observedAt: _now() };
    if (lastResult.ok) lastSuccessAt = lastResult.observedAt;
    return lastResult;
  }

  /**
   * One NON-PRIMARY domain pass. Permission to upload is the CURRENT primary ACK plus the
   * verified enabled row — never this box's incoming admission, which is empty on a leaf. The cursor
   * comes from the primary's OWN-KEY sequence read THIS round, and the sticky home claim (a HEADER) is
   * sent only after the primary's native identity is known and the local membership has been checked
   * against it.
   */
  async function _nonPrimaryDomain({ pinned, transport, plan, domain, primaryRow }) {
    const local = await _localVector(domain, { includeMembership: domain === 'brain' });
    if (!local.ok) return refused(local.code || 'population_local_unavailable', { domain });
    const localJson = local.json || {};
    if (!_seedDone(domain, localJson)) return { ok: false, state: 'seed_pending', domain };
    const ownOriginId = _ownOriginId(domain, localJson, pinned);
    if (!ownOriginId) return refused('population_origin_mismatch', { domain });
    const localHome = _membershipHome(localJson);
    // A home this box ALREADY knows (a durable binding) that disagrees with the primary identity is a
    // migration: refused BEFORE any dispatch, claim or upload — zero network beyond the local read.
    const knownPrimary = await _knownPrimaryIdentity({ pinned, domain, primaryCtmId: plan.primary });
    if (knownPrimary && localHome && localHome !== knownPrimary) return refused('memory_home_migration_required', { domain });
    // The permission to dial is re-checked immediately before the GET ...
    const beforeGet = _permission(pinned, plan.primary);
    if (beforeGet) {
      counters.refused += 1;
      // A LOCAL permission refusal never touched the wire, so it has no HTTP status — the code is
      // the whole fact. The replication outcome for this same refusal is recorded once, below.
      _reason(beforeGet);
      return refused(beforeGet, { domain });
    }
    const remote = await transport.getVector({
      row: primaryRow, domain, scope: 'own-origin',
      query: { originInstanceId: ownOriginId, ...(domain === 'brain' ? { includeMembership: true } : {}) },
      assignmentDigest: pinned.digest, assignmentRevision: pinned.revision,
    });
    if (!remote.ok) {
      counters.refused += 1;
      // The transport's refusal is the ONE place the reply's HTTP status and its brand-header fact
      // (`absent` vs `differs`) are knowable. Both ride the result back, so the replication line for
      // this same outcome names them too; nothing else off the wire is copied.
      const facts = refusalFacts(remote);
      _reason(remote.code, facts);
      await _noteRefusal(remote, primaryRow.instanceId);
      // …plus the transport's closed CAUSE beside them, and only that token: the reason
      // ring keeps its exact `{code, at, status?, brandHeader?}` shape (`facts` is unchanged), while the
      // replication outcome records WHY the dial gave up.
      return refused(remote.code, { domain, ...facts, cause: _refusalCause(remote) });
    }
    const remoteJson = remote.json || {};
    const primaryNativeId = typeof remoteJson.instanceId === 'string' ? remoteJson.instanceId : '';
    if (!native.isUsableBrainId(primaryNativeId)) return refused('population_target_invalid', { domain });
    if (domain === 'brain') {
      // ... and again AFTER the await, before the binding write: a stop, a digest change or a revoked
      // ACK that landed while the GET was in flight must produce ZERO claim and ZERO upload.
      const afterGet = _permission(pinned, plan.primary);
      if (afterGet) return refused(afterGet, { domain });
      const identity = await _bindPrimaryIdentity({ pinned, domain, primaryNativeId, primaryCtmId: plan.primary });
      if (!identity.ok) return refused(identity.code, { domain });
      const beforeClaim = _permission(pinned, plan.primary);
      if (beforeClaim) return refused(beforeClaim, { domain });
      const remoteMembership = native.inspectMembership({ membership: remoteJson.membership, expectedHomeId: primaryNativeId });
      if (!remoteMembership.ok) return refused(remoteMembership.code, { domain });
      // The LOCAL membership is checked against the freshly verified primary: an existing FOREIGN home
      // is a migration — no claim, no upload, no local write.
      const localMembership = native.inspectMembership({ membership: localJson.membership, expectedHomeId: primaryNativeId });
      if (!localMembership.ok) return refused(localMembership.code, { domain });
      const claim = await _claimLocalHome({ pinned, domain, primaryNativeId });
      if (!claim.ok) return refused(claim.code, { domain });
      const afterClaim = _permission(pinned, plan.primary);
      if (afterClaim) return refused(afterClaim, { domain });
      ownUpload[domain] = { ...ownUpload[domain], homeVerified: true, digest: pinned.digest, observedAt: _now() };
    }
    return _ownUpload({ pinned, transport, domain, row: primaryRow, localJson, remoteJson, primary: plan.primary });
  }

  const {
    _seedDone, _membershipHome, _knownPrimaryIdentity, _bindPrimaryIdentity, _bindSelf, _claimLocalHome, _readOrigin,
  } = _originIdentity();

  /**
   * The ORIGIN IDENTITY group: the seed/membership verdicts read from a local vector, the OWNER-strict
   * (pool, domain, source CTM id) -> native id binding — for the PRIMARY's identity and for this box's own
   * — the sticky local home claim, and the durable binding read behind them. Every member closes over the
   * SAME live `deps`, `primaryIdentity` and fence: nothing here snapshots a dependency, an epoch or a
   * digest, and each `await` keeps its fence re-check in the exact position it held inline.
   */
  function _originIdentity() {
    /** The seed verdict per domain: the brain reads `clockSeedDone`, the conversation `seedDone`. */
    function _seedDone(domain, localJson) {
      return domain === 'brain' ? localJson.clockSeedDone === true : localJson.seedDone === true;
    }

    function _membershipHome(localJson) {
      const membership = localJson && localJson.membership;
      if (!native.isPlainObject(membership)) return '';
      const home = membership.homeInstanceId;
      return typeof home === 'string' && home ? home : '';
    }

    /** The learned primary identity for this digest, from the DURABLE binding (never from a local VV). */
    async function _knownPrimaryIdentity({ pinned, domain, primaryCtmId }) {
      if (primaryIdentity.digest !== pinned.digest) {
        primaryIdentity.digest = pinned.digest;
        primaryIdentity.brain = '';
        primaryIdentity.conversation = '';
      }
      if (primaryIdentity[domain]) return primaryIdentity[domain];
      if (!native.isValidCtmId(primaryCtmId)) return '';
      const read = await _readOrigin({ pinned, domain, sourceInstanceId: primaryCtmId });
      const origin = read && read.binding && typeof read.binding.originInstanceId === 'string' ? read.binding.originInstanceId : '';
      if (native.isUsableBrainId(origin)) primaryIdentity[domain] = origin;
      return primaryIdentity[domain];
    }

    /**
     * Bind the PRIMARY's CTM id -> its native origin id, ONCE per digest, owner-strict. A binding that
     * already names a DIFFERENT origin is a migration — never an overwrite, never a re-home.
     */
    async function _bindPrimaryIdentity({ pinned, domain, primaryNativeId, primaryCtmId }) {
      const known = await _knownPrimaryIdentity({ pinned, domain, primaryCtmId });
      if (known) return known === primaryNativeId ? { ok: true, identity: known } : refused('memory_home_migration_required');
      const binding = _facade('originBinding');
      if (!binding || typeof binding.bindOrigin !== 'function') return refused('population_origin_owner_unavailable');
      if (!native.isValidCtmId(pinned.poolId)) return refused('population_setup_required');
      try {
        await binding.bindOrigin({ db: deps.db, poolId: pinned.poolId, domain, sourceInstanceId: primaryCtmId, originInstanceId: primaryNativeId });
        primaryIdentity[domain] = primaryNativeId;
        return { ok: true, identity: primaryNativeId };
      } catch (err) {
        const code = namedCode(err);
        if (code.includes('conflict')) return refused('memory_home_migration_required');
        return refused(code || 'population_origin_mismatch');
      }
    }

    /**
     * The primary binds its OWN (pool, domain, source CTM id) -> native id durably BEFORE it accepts a
     * feed identity. The owner store is the only authority: a conflict is a NAMED refusal, never an
     * overwrite and never an automatic migration.
     */
    async function _bindSelf({ pinned, domain, selfId }) {
      const binding = _facade('originBinding');
      if (!binding || typeof binding.bindOrigin !== 'function') return refused('population_origin_owner_unavailable');
      if (!native.isValidCtmId(pinned.poolId)) return refused('population_setup_required');
      try {
        await binding.bindOrigin({ db: deps.db, poolId: pinned.poolId, domain, sourceInstanceId: pinned.self, originInstanceId: selfId });
        return { ok: true };
      } catch (err) {
        return refused(namedCode(err) || 'population_origin_mismatch');
      }
    }

    /**
     * The sticky local home claim: an EMPTY local brain apply whose home is the verified primary
     * brain id, carried in the `X-CTM-Memory-Sync-Home` HEADER (the Memda apply route reads the raw
     * header and ignores any body field). Memda's own owner transaction refuses a conflicting existing
     * home — and this box never re-homes itself.
     */
    async function _claimLocalHome({ pinned, domain, primaryNativeId }) {
      if (domain !== 'brain') return { ok: true, skipped: 'no_home_claim_for_ctm_data' };
      const before = _fence(pinned);
      if (before) return refused(before);
      const body = {
        sourceInstanceId: primaryNativeId,
        entries: [],
        responseOriginInstanceId: primaryNativeId,
      };
      const applied = await _localApply(domain, body, { homeClaim: primaryNativeId });
      // A stop or a configuration edit that landed while the claim was in flight must not be recorded as
      // a fresh proof: the caller publishes nothing for this domain.
      const after = _fence(pinned);
      if (after) return refused(after);
      if (!applied.ok) return refused(applied.code || 'population_local_unavailable');
      return { ok: true };
    }

    async function _readOrigin({ pinned, domain, sourceInstanceId }) {
      const binding = _facade('originBinding');
      if (!binding || typeof binding.readOrigin !== 'function') return null;
      try {
        return await binding.readOrigin({ db: deps.db, poolId: pinned.poolId, domain, sourceInstanceId });
      } catch {
        return null; // an unreadable binding is handled by the caller's own refusal
      }
    }

    return { _seedDone, _membershipHome, _knownPrimaryIdentity, _bindPrimaryIdentity, _bindSelf, _claimLocalHome, _readOrigin };
  }


  const { ready: _ready, readyReason: _readyReason, snapshot } = _readiness();

  /**
   * The READINESS group: this node's own proof verdict, the NAMED reason a proof is missing, and the one
   * bounded reader snapshot. Every member closes over the SAME outer mutable proof state (`ownUpload`,
   * `replica`, `stopped`, `lastResult`, `lastSuccessAt`, `counters`, `reasons`) and reads it LIVE at call
   * time — no state is snapshotted and no facade is captured, so a write made anywhere else in this
   * producer is visible here at once.
   */
  function _readiness() {
    /**
     * This node's readiness, computed LIVE against the CURRENT runtime facts. Every proof is
     * PINNED to the digest it was taken under, so:
     *   * an external assignment/revision change (a new digest) invalidates it immediately — no
     *     `configure()` call is needed for the old ready to stop being reported at the new digest;
     *   * a LOST acknowledgement, a stop(), or a memory-home assignment that moved all read `false`;
     *   * the replica markers are required ONLY where this box is an explicit replica holder (the
     *     assignment's standby, or a node whose own configured role says `historyMode === 'offline'`).
     *     An ordinary on-demand leaf is ready on its own proofs alone — never blocked on markers it will
     *     never have.
     */
    function _ready({ configured, role, plan, snapshot }) {
      if (!configured || stopped) return false;
      if (!plan || plan.ok !== true) return false;
      const digest = snapshot && typeof snapshot.assignmentDigest === 'string' ? snapshot.assignmentDigest : '';
      if (!digest) return false;
      if (!_homeFence(plan.primary).ok) return false; // the memory-home assignment must still name the primary
      const homeVerified = (domain) => ownUpload[domain].homeVerified === true && ownUpload[domain].digest === digest;
      if (role === 'primary') return homeVerified('brain') && homeVerified('conversation');
      if (!homeVerified('brain')) return false;
      if (!_acknowledged(snapshot, plan.primary)) return false; // the ACK must still be current RIGHT NOW
      if (ownUpload.brain.caughtUp !== true || ownUpload.brain.digest !== digest) return false;
      if (ownUpload.conversation.caughtUp !== true || ownUpload.conversation.digest !== digest) return false;
      if (!_isReplicaHolder(plan, snapshot)) return true;
      return replica.brain.complete === true && replica.brain.digest === digest
        && replica.conversation.complete === true && replica.conversation.digest === digest;
    }

    /**
     * Does THIS node hold a replica by role? The assignment's standby, or a node whose own configured
     * role block says `historyMode === 'offline'` — INDEPENDENT of the hub role's `enabled` flag, because
     * the data choice is not the role choice.
     */
    function _isReplicaHolder(plan, snapshot) {
      const roots = Array.isArray(snapshot && snapshot.roots) ? snapshot.roots : [];
      if (roots.length > 1 && snapshot.self === roots[1] && snapshot.self === plan.standby) return true;
      const role = _facade('hubRole');
      let block = null;
      try { block = role && typeof role.currentHubRole === 'function' ? role.currentHubRole() : null; } catch { block = null; }
      return !!(block && block.historyMode === 'offline');
    }

    /**
     * The readiness verdict — `{ reason, detail }` — from the ONE ordered check
     * chain (`readyVerdict` in lib/population-readiness.js). `reason` is EXACTLY the value this function returned before
     * this change (the chain reproduces the branches it used to spell out inline, in the same order, with the
     * same laziness — `plan.primary`, the facades and `_isReplicaHolder` are still read only when the
     * checks before them passed), and `detail` names WHICH check failed, from the closed `READY_DETAILS`.
     */
    function _verdict({ configured, role, plan, snapshot }) {
      const digest = snapshot && typeof snapshot.assignmentDigest === 'string' ? snapshot.assignmentDigest : '';
      return readyVerdict({
        configured: configured === true,
        stopped,
        role,
        plan,
        digest,
        // Lazy on purpose: a predicate is evaluated only if every earlier check passed, exactly as the
        // inline chain did (an unconfigured box never reads the responsibility fence, never asks the
        // hub-role facade and never touches the proof records).
        homeFenceOk: () => plan && _homeFence(plan.primary).ok === true,
        acknowledged: () => _acknowledged(snapshot, plan.primary),
        isReplicaHolder: () => _isReplicaHolder(plan, snapshot),
        ownUpload,
        replica,
      });
    }

    function _readyReason(inputs) {
      return _verdict(inputs).reason;
    }

    /**
     * One bounded snapshot: counts, reasons and per-node readiness. NO vectors, NO entry content and NO
     * rosters — a reader can never reconstruct data (or another box's rows) from it.
     */
    function snapshot() {
      const { snapshot: runtimeSnapshot } = _context();
      const configured = !!(runtimeSnapshot && runtimeSnapshot.configured === true);
      const plan = configured ? native.planTargets({ snapshot: runtimeSnapshot, rowFor: _rowFor, isAdmitted: _isAdmitted }) : null;
      const role = !configured ? 'unconfigured' : (plan && plan.ok ? plan.role : 'invalid');
      const readyInputs = { configured, role, plan, snapshot: runtimeSnapshot };
      // ONE verdict for both fields, so `readyReason` and `readyDetail` can never describe
      // two different checks. `readyReason` keeps the exact value it has always had.
      const verdict = _verdict(readyInputs);
      return {
        configured,
        mode: role,
        digest: runtimeSnapshot && typeof runtimeSnapshot.assignmentDigest === 'string' ? runtimeSnapshot.assignmentDigest : null,
        // The stamp of the last ACTUAL successful read/tick — never the getter's own clock, so a reader
        // can tell a fresh proof from a stale one.
        observedAt: lastSuccessAt,
        lastTickAt: lastResult ? lastResult.observedAt : 0,
        stopped,
        ready: _ready(readyInputs),
        readyReason: verdict.reason,
        // WHICH of the checks behind `readyReason` failed — a member of the
        // closed `READY_DETAILS`, or null when this box is ready (nothing failed). Additive: every
        // reader of `readyReason` keeps the value it always had.
        readyDetail: verdict.detail,
        readyDigest: _ready(readyInputs)
          ? (runtimeSnapshot && typeof runtimeSnapshot.assignmentDigest === 'string' ? runtimeSnapshot.assignmentDigest : null)
          : null,
        proofs: {
          homeVerified: { brain: ownUpload.brain.homeVerified === true, conversation: ownUpload.conversation.homeVerified === true },
          caughtUp: { brain: ownUpload.brain.caughtUp === true, conversation: ownUpload.conversation.caughtUp === true },
          proofDigests: {
            brain: ownUpload.brain.digest || null,
            conversation: ownUpload.conversation.digest || null,
            replicaBrain: replica.brain.digest || null,
            replicaConversation: replica.conversation.digest || null,
          },
        },
        ownUpload: { brain: { ...ownUpload.brain }, conversation: { ...ownUpload.conversation } },
        // The per-domain replica words, plus `stalled[]` — the replication directions
        // this box has been failing to move for a day (the recorder's own alarm list, `lib/
        // replication-outcomes.js#snapshot().stalled`, which `GET /api/population/status` also publishes
        // as the top-level `replication.stalled`). One source of truth: this is a COPY of that list, so
        // the producer's own status read and the population route can never disagree.
        replication: {
          brain: { ...replica.brain },
          conversation: { ...replica.conversation },
          stalled: stalledDirections(),
        },
        defaultReplicaTargets: plan && plan.ok ? [...plan.defaultReplicaTargets] : [],
        extraOfflineReplicas: plan && plan.ok ? [...plan.extraOfflineReplicas] : [],
        // Derive the count from the SAME plan as the list above, so `counts.extraOfflineReplicas`
        // and `extraOfflineReplicas` can never disagree (one recipient = one count, never per domain).
        counts: {
          ...counters,
          extraOfflineReplicas: plan && plan.ok ? plan.extraOfflineReplicas.length : 0,
          // The bounded reason LEDGER itself (at most REASON_LIMIT entries, oldest evicted
          // first — the bound `_reason` already applies), so `GET /api/population/status`
          // `data.counts.reasons` names why a copy phase sent nothing, per domain. Same entries as the
          // top-level `reasons` below; this field used to hold only `.length`.
          reasons: reasons.map((entry) => ({ ...entry })),
        },
        reasons: reasons.map((entry) => ({ ...entry })),
        lastResult: lastResult ? { ok: lastResult.ok, role: lastResult.role, observedAt: lastResult.observedAt } : null,
        limits: {
          pageEntries: native.MAX_PAGE_ENTRIES,
          pageBytes: native.PAGE_BYTES,
          maxPages: native.MAX_PAGES,
          maxHttpBodyBytes: native.MAX_HTTP_BODY_BYTES,
        },
        configEpoch,
      };
    }

    /**
     * The replication directions this box has been failing for a day, as the
     * recoder's own bounded alarm list. A COPY of module state — no I/O, no write, and an unreadable
     * recorder answers an empty list rather than failing the status read.
     */
    function stalledDirections() {
      try {
        const listed = replicationOutcomes.snapshot();
        return listed && Array.isArray(listed.stalled) ? listed.stalled.map((entry) => ({ ...entry })) : [];
      } catch {
        return []; // expected: diagnostics never fail the status read
      }
    }

    return { ready: _ready, readyReason: _readyReason, snapshot };
  }

  /**
   * The receiver companion's note, recorded ONLY after an ACTUAL successful awaited owner apply — an
   * HTTP body alone is never trust. `complete: true` marks the feed complete for the CURRENT digest;
   * `false` marks it as still catching up.
   */
  function noteReplicaApplied({ domain, assignmentDigest, complete } = {}) {
    if (!DOMAINS.includes(domain)) return refused('population_domain_invalid');
    const { snapshot: runtimeSnapshot } = _context();
    const current = runtimeSnapshot && runtimeSnapshot.configured === true ? runtimeSnapshot.assignmentDigest : null;
    if (!current || assignmentDigest !== current) return refused('population_configuration_changed');
    replica[domain] = { complete: complete === true, digest: assignmentDigest, observedAt: _now() };
    return { ok: true, domain, complete: complete === true, digest: assignmentDigest };
  }

  function start() {
    stopped = false; // re-enable explicitly; nothing else is reset (counters and fences survive)
    return { ok: true, started: true };
  }

  function stop() {
    stopped = true;
    generation += 1; // the cancellation epoch: an in-flight tick can neither write nor publish late
    // A stop INVALIDATES every proof: readiness is never re-asserted from an observation taken
    // before the stop, and `start()` is not a reset — it takes a fresh successful tick to prove
    // anything again. Counters and the learned identities deliberately survive.
    for (const domain of DOMAINS) {
      ownUpload[domain] = { ...ownUpload[domain], caughtUp: false, homeVerified: false, digest: null };
      replica[domain] = { ...replica[domain], complete: false, digest: null };
    }
    return { ok: true, stopped: true };
  }

  function configure(next = {}) {
    deps = { ...deps, ...normalizeDeps(next) };
    configEpoch += 1;
    generation += 1; // a configuration edit invalidates every prior ready/ACK observation
    for (const domain of DOMAINS) {
      ownUpload[domain] = { ...ownUpload[domain], caughtUp: false, homeVerified: false, digest: null };
      replica[domain] = { complete: false, digest: null, observedAt: _now() };
    }
    return { ok: true, configEpoch };
  }

  return {
    configure,
    tick,
    snapshot,
    stop,
    start,
    noteReplicaApplied,
    isRunning: () => running !== null,
    _generation: () => generation,
  };
}

/** The runtime's CURRENT verified acknowledgement of one target: an exact membership in the list. */
function _acknowledged(snapshot, targetId) {
  return !!(snapshot && Array.isArray(snapshot.acknowledgedTargets) && snapshot.acknowledgedTargets.includes(targetId));
}

function _brainSyncEnabled(env) {
  try {
    return require('./env-flags').createEnvFlags({ env }).boolFlag('CTM_SYNC_BRAIN_ENABLED', true);
  } catch {
    return true; // an unreadable flag source is not a reason to invent a second kill switch
  }
}

function namedCode(err) {
  if (err && typeof err.code === 'string' && /^[A-Za-z_]+$/.test(err.code)) return err.code.toLowerCase();
  if (err && typeof err.message === 'string' && /^[a-z_]+$/.test(err.message)) return err.message;
  return '';
}

/**
 * The CLOSED cause token for a refusal the transport handed back — the transport's own
 * errno word when it named one (`refused`, `dns`, `timeout`, `reset`, `tls`, `body`), else the HTTP
 * STATUS CLASS of the reply it carried (`http_4xx` / `http_5xx`). It is read off the refusal's own
 * `status`, which every transport refusal already carries, through the transport's own closed mapper
 * (`causeOfStatus`) — one vocabulary, never a second table here. The token travels only far enough to be
 * recorded, and the recorder normalizes it again; it is never a message, a host, an address or a URL.
 * (`status` is read RAW, not through `refusalFacts`: a transport fault carries the 0 that filter drops,
 * and a class named off a 0 would be an invented fact — the transport's own cause is used there.)
 */
function _refusalCause(refusal) {
  const named = refusal && typeof refusal.cause === 'string' ? refusal.cause : '';
  if (named) return named;
  return causeOfStatus(refusal && refusal.status);
}

/**
 * Record ONE native outcome. `peer` is the box the page was sent to (the assignment's
 * primary for an own-origin upload, the feed's target for a replica feed), `domain` the data domain.
 * Codes/counts/ids only — never a page, a body or a URL — and the recorder is diagnostics: it never
 * throws and never changes the result it is handed. Called from the tick's own decision sites, so one
 * outcome is recorded exactly once.
 */
function recordNativeOutcome(path, peer, domain, result) {
  if (!result || typeof result !== 'object') return;
  replicationOutcomes.record({
    path,
    peer,
    domain,
    ok: result.ok === true,
    code: result.code || result.state || '',
    pages: Number(result.pages) || 0,
    applied: Number(result.applied) || Number(result.entries) || 0,
    // A refusal's two closed facts ride the result (`_nonPrimaryDomain` puts them there) and are
    // handed on verbatim; `record` normalizes them through the same closed-set filter, so neither a
    // ring entry nor the emitted line can hold anything but the numeric status and the two words.
    status: result.status,
    brandHeader: result.brandHeader,
    // The transport's closed CAUSE — WHY it gave up (`refused`, `dns`, `http_5xx`, …).
    // It is handed on verbatim and normalized by the recorder, so nothing but a list member is stored.
    cause: result.cause,
    // "work pending" — this producer's own statement. A direction that just PROVED it has
    // nothing left to send has none (the own-upload drained to the target's key, or the feed closed on
    // its empty checkpoint); every other outcome, refusals included, is an attempt on a direction that
    // still holds data — which is why the tick dialled at all.
    pending: result.caughtUp !== true && result.checkpoint !== true,
  });
}

async function _memdaRequest(memda, pathname, { method = 'GET', body = null, headers = null } = {}) {
  if (!memda || typeof memda.requestJson !== 'function') return refused('population_local_unavailable');
  const options = { method, ...(body == null ? {} : { body }), ...(headers ? { headers } : {}) };
  try {
    const res = await memda.requestJson(pathname, options);
    const status = Number(res && res.status) || 0;
    if (status === 0) return refused('population_local_unavailable');
    if (status < 200 || status >= 300) return refused(`population_local_http_${status}`);
    return { ok: true, status, json: (res && res.json) || null };
  } catch {
    return refused('population_local_unavailable'); // never echo a stack or a URL
  }
}

/**
 * ONE conversation owner op, through the RUNNER when one is injected.
 *
 * `deps.db` is the main process's `db-owner-client` PROXY, whose closed mutation surface answers
 * `db[property]` — and the nine conversation-sync actions (`conversationSyncVector|Changes|Apply`)
 * live only in db.js's `DB_OWNER_MUTATION_ACTIONS` map, never on its `module.exports`, so reading the
 * op off the proxy returns `undefined` and every conversation read refused
 * `population_local_unavailable` (so the conversation replica feed never moved a row).
 *
 * `deps.runOwnerAction(action, args)` is the SAME `runCtm._runCtmDbWorkerOp('runDbMutation', …)` seam
 * lib/api/conversation-sync-routes.js already reaches those ops through (server/init/13.js injects it);
 * the raw `db[action](...args)` fallback below stays for the callers that really hold the db — the
 * tests and the hosted workers. Both paths answer the one `{ok, status, json}` shape, and every
 * failure — a throw, a missing op — is the same named `population_local_unavailable` refusal.
 */
async function _ownerRequest(db, action, args, runOwnerAction) {
  if (typeof runOwnerAction === 'function') {
    try {
      const json = await runOwnerAction(action, args);
      return { ok: true, status: 200, json: json && typeof json === 'object' ? json : null };
    } catch {
      return refused('population_local_unavailable');
    }
  }
  if (!db || typeof db[action] !== 'function') return refused('population_local_unavailable');
  try {
    const json = await db[action](...args);
    return { ok: true, status: 200, json: json && typeof json === 'object' ? json : null };
  } catch {
    return refused('population_local_unavailable');
  }
}

function normalizeDeps(input = {}) {
  return {
    ...input,
    storageBrand: input.storageBrand !== undefined ? resolveStorageBrand(input.storageBrand) : undefined,
  };
}

/**
 * The DEFAULT machine-row reader the production singleton wires.
 *
 * WHY `db` IS REQUIRED — NOT OPTIONAL. `lib/machine-registry.js#listMachines(deps)` reads its rows
 * through `_rows(deps)`, which returns `[]` unless `deps.db.listMachineRows` is a function. The
 * earlier singleton called `listMachines({})`, so the default reader found NO row, EVER, and every
 * consumer of `_rowFor` was starved at once: the replica targets, the primary row for a member's own
 * upload and `_dialableRow`. The machine was listed as `reachable` by `GET /api/machines` while
 * `GET /api/population/status` read `population_feed_skipped:{brain,conversation}:no_row` on every
 * tick and the coordinator switch sent zero data frames. The caller already holds
 * the right db: `server/init/13.js` configures this producer with `db: S.dbModule`, the same db whose
 * `listMachineRows()` the machine-row seam reads — so `_rowFor` passes it.
 *
 * THE SIBLING CONTRACT: `lib/population-history.js#machineRowsOf` reads `listMachines({ db: d.db })`
 * and takes `.machines` (tolerating a bare array as the legacy/injected DI shape). Same read, here.
 *
 * @returns {object|null} the registry VIEW (`lib/machine-registry.js#_machineView`) for `peerId`, or
 *          null when no row matches or the registry cannot be read at all.
 */
function defaultMachineRow(peerId, db) {
  try {
    const listed = require('./machine-registry').listMachines({ db });
    const rows = Array.isArray(listed)
      ? listed
      : (listed && Array.isArray(listed.machines) ? listed.machines : []);
    return rows.find((row) => row && row.instanceId === String(peerId)) || null;
  } catch {
    return null; // expected: an unreadable registry is not a recipient
  }
}

// The production singleton: LAZY, cached facades (one require per process) plus the hosted worker's own
// db/memda context injected at configure() time. No timer is started by this module.
let _singleton = null;

function _instance() {
  if (!_singleton) {
    _singleton = createPopulationData({
      configuration: () => require('./population-configuration'),
      runtime: () => require('./population-runtime'),
      hubRole: () => require('./hub-role'),
      originBinding: () => require('./population-origin-binding'),
      runBulk: (...args) => require('./population-bulk-budget').runBulk(...args),
      // The db-aware default reader — `_rowFor` hands it the producer's own db, so the
      // registry actually finds a row (the earlier inline `listMachines({})` never could).
      machineRow: defaultMachineRow,
      memda: () => require('./memda-client'),
    });
  }
  return _singleton;
}

module.exports = {
  createPopulationData,
  // The db-aware default cached machine-row reader, exported for its own contract test
  // (the singleton above wires it too).
  defaultMachineRow,
  configure: (deps) => _instance().configure(deps),
  tick: (options) => _instance().tick(options),
  snapshot: () => _instance().snapshot(),
  stop: () => _instance().stop(),
  start: () => _instance().start(),
  noteReplicaApplied: (note) => _instance().noteReplicaApplied(note),
  _resetForTests: () => { _singleton = null; },
  // The conversation owner-op ROUTER, exported for its own contract test. Three of its
  // four call sites are reachable through `tick()`; `_localApply('conversation', …)` is NOT — its only
  // caller, `_claimLocalHome`, is gated to the brain domain, and the arrive-side conversation apply is
  // issued by lib/api/conversation-sync-routes.js. The runner routing of that one call site can
  // therefore only be proved by calling the router directly with the same arguments it is given there.
  _ownerRequest,
  DOMAINS,
  // The closed readiness-detail vocabulary and the ONE check chain that
  // produces it, exported so their contract (every check names itself; every name is a member) can be
  // proved directly, without building sixteen producer fixtures.
  READY_DETAILS,
  readyVerdict,
};
