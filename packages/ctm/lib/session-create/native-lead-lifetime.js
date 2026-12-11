'use strict';

// The PRIVATE resource-lifetime association for a native mTLS lead, plus the one
// production-used cleanup FACTORY the final exit handlers call.
//
// What this module is
// -------------------
// A cleanup ASSOCIATION keyed by the exact immutable owner tuple the native carrier was registered
// with. It answers exactly one question: "given THIS captured owner, which private settings lease and
// which exit obligation belong to it?"
//
// What it is NOT
// --------------
// It is not authority. `_leadTokensBySession` and the proxy's own token registry remain the ONLY
// authorization/current-owner authority; this module is never consulted to decide whether a request
// may run, and it never resolves a record by session id (a replacement owner for the same session is a
// DIFFERENT token and therefore a different record, and a stale callback must never reach it).
// Ownership spread copies carry public metadata only — the lease, the phases, the claims and the exit
// observer live behind opaque captures, so they cannot leak into an ownership object, a session DTO,
// startup args/env, or a persisted recipe. No public helper here returns a raw record or lease.
//
// The four rules this module exists to enforce
// -------------------------------------------------------------------------
//   COMMIT IS SYNCHRONOUS. A NEW prepared lease is committed the moment the PTY spawn returns,
//      before the startup reservation is constructed. An ADOPTED lease is already committed, so
//      attaching a claim NEVER calls its deliberately non-launchable `commit()`.
//   FILES MAY BE REMOVED ONLY AFTER PROOF. Removal requires EITHER a latched, confirmed actual PTY
//      exit (the independent observer, or the same classification applied to a final handler's FULL
//      event) OR a prepared lease that was never consumed (no process ever existed). A generic revoke,
//      a rollback, a kill intent, a synthetic/unknown event or a bare "the handler ran" is NOT proof:
//      those paths revoke the exact grant/row and PRESERVE the files, keeping the association open so
//      the later real exit still completes the cleanup.
//   OWNER AND FILE PHASES ARE INDEPENDENTLY IDEMPOTENT. The row revoke and the grant revoke each
//      latch on their own success, so a retry after a partial failure performs only the phases that
//      are still outstanding and can still reach the file phase (the bug: a repeated row delete
//      returned "0 removed" and the public revoker then reported false forever, so the files were
//      never reached).
//   ASSOCIATIONS ARE NOT TOMBSTONES. A completed lifetime deletes its association (only when the
//      map still holds THAT record). A capture taken before completion keeps working through its own
//      latched retired state, and a claim that arrives after completion can never attach to a dead
//      host. There is no second retired-token history, no TTL and no timer.
//
// No timer, no retry loop, no new registry and no new auth authority is introduced: every operation
// here is caller-driven (spawn return, `onExit`, an explicit release intent, or shutdown).

// The cleanup association. Keyed by the exact registered token, so a NEWER token for the same session
// can never be reached from an older record.
const RECORDS_BY_TOKEN = new Map();
// capture -> {record, claimId, kind}. Opaque by construction: a capture is the only way in, and it is
// never serialized, spread into a DTO, or written to a recipe.
const CAPTURE_STATE = new WeakMap();
// Bounded evidence retention: enough to report WHY files were kept, never an unbounded log.
const MAX_RETAINED_EXIT_EVENTS = 8;
const MAX_RETAINED_OBLIGATIONS = 8;
const MAX_OBLIGATION_DETAIL = 160;

const LIFETIME_MODES = Object.freeze({ PREPARED: 'prepared', ADOPTED: 'adopted' });
const LIFETIME_CAPTURE_KINDS = Object.freeze({ PREPARE: 'prepare', CLAIM: 'claim', EXIT: 'exit' });

const LIFETIME_CODES = Object.freeze({
  OWNER_INVALID: 'lifetime_owner_invalid',
  RECORD_ABSENT: 'lifetime_record_absent',
  RECORD_RETIRED: 'lifetime_record_retired',
  TOKEN_REBOUND: 'lifetime_token_rebound',
  LEASE_REQUIRED: 'lifetime_lease_required',
  CAPTURE_INVALID: 'lifetime_capture_invalid',
  CAPTURE_NOT_A_CLAIM: 'lifetime_capture_not_a_claim',
  PROCESS_UNAVAILABLE: 'lifetime_process_unavailable',
  PROCESS_MISMATCH: 'lifetime_observer_process_mismatch',
  HOST_CLASSIFICATION_MISSING: 'lifetime_host_classification_missing',
  OBSERVER_UNAVAILABLE: 'lifetime_exit_observer_unavailable',
  OBSERVER_FAILED: 'lifetime_exit_observer_failed',
  OWNER_REVOKE_FAILED: 'lifetime_owner_revoke_failed',
  FILE_RELEASE_FAILED: 'lifetime_file_release_failed',
  ARGS_INVALID: 'lifetime_args_invalid',
  LEASE_UNAVAILABLE: 'lifetime_lease_unavailable',
  ADOPTION_FAILED: 'lifetime_adoption_failed',
  ADOPTION_VERIFY_FAILED: 'lifetime_adoption_verify_failed',
  GRANT_REVOKE_FAILED: 'lifetime_grant_revoke_failed',
});

let claimSequence = 0;

function _detail(value) {
  return String((value && value.message) || value || '').slice(0, MAX_OBLIGATION_DETAIL);
}

// The exact immutable native owner union this association is keyed by. A record whose any
// field differs from a captured owner is NOT that owner's record — which is what makes a stale
// callback unable to touch a replacement.
function _tupleOf(sessionId, ownership) {
  if (!ownership || typeof ownership !== 'object') return null;
  const token = typeof ownership.token === 'string' && ownership.token ? ownership.token : null;
  if (!token) return null;
  const ctmSessionId = String(ownership.ctmSessionId ?? sessionId ?? '');
  // An EXPLICIT caller session id that disagrees with the ownership tuple is
  // refused outright. Silently preferring one of the two would let a cross-session capture reach
  // another session's record.
  if (sessionId !== undefined && sessionId !== null && String(sessionId) !== ctmSessionId) return null;
  const processGeneration = Number(ownership.processGeneration);
  const providerThreadId = ownership.providerThreadId == null ? '' : String(ownership.providerThreadId);
  const carrier = String(ownership.nativeTransport || '');
  const fingerprint = String(ownership.nativeCertFingerprint || '');
  const settingsRef = String(ownership.nativeSettingsRef || '');
  if (!ctmSessionId || !Number.isSafeInteger(processGeneration) || processGeneration < 1) return null;
  return { token, ctmSessionId, processGeneration, providerThreadId, carrier, fingerprint, settingsRef };
}

function _matches(record, tuple) {
  return !!record && !!tuple
    && record.token === tuple.token
    && record.ctmSessionId === tuple.ctmSessionId
    && record.processGeneration === tuple.processGeneration
    && record.providerThreadId === tuple.providerThreadId
    && record.carrier === tuple.carrier
    && record.fingerprint === tuple.fingerprint
    && record.settingsRef === tuple.settingsRef;
}

function _coalesceKey(tuple) {
  return [tuple.token, tuple.processGeneration, tuple.providerThreadId, tuple.fingerprint, tuple.settingsRef].join('|');
}

function _captureFor(record, claimId, kind) {
  const capture = Object.freeze({ kind, claimId: claimId || null });
  CAPTURE_STATE.set(capture, { record, claimId: claimId || null, kind });
  return capture;
}

function _stateFor(capture) {
  return capture && typeof capture === 'object' ? CAPTURE_STATE.get(capture) || null : null;
}

function _recordFor(capture) {
  const state = _stateFor(capture);
  return state ? state.record : null;
}

function _exactRecord(tuple) {
  if (!tuple) return null;
  const record = RECORDS_BY_TOKEN.get(tuple.token);
  return _matches(record, tuple) ? record : null;
}

function _retainBounded(list, entry, limit = MAX_RETAINED_EXIT_EVENTS) {
  list.push(entry);
  while (list.length > limit) list.shift();
}

function _retainObligation(record, entry) {
  _retainBounded(record.obligations, entry, MAX_RETAINED_OBLIGATIONS);
}

// The row and grant callbacks are the EXACT deps the launch was prepared with — bound
// once, at record creation, as private leaf closures. This module never reaches for a global service:
// a record prepared with a test/injected supervisor can only ever call that supervisor. Callers that
// hold no service at all bind a leaf that reports an explicit failure, which is retained and visible.
function _bindOwnerPhases(sessionId, ownership, options) {
  const rowRevoke = typeof options.rowRevoke === 'function' ? options.rowRevoke : null;
  const grantRevoke = typeof options.grantRevoke === 'function' ? options.grantRevoke : null;
  // Only the two leaf callbacks are retained: the record already carries the exact tuple, and the raw
  // ownership object (which may be a caller's live reference) is never stored here.
  void sessionId;
  void ownership;
  return { rowRevoke, grantRevoke };
}

function _createRecord(tuple, options) {
  return {
    ...tuple,
    lease: options.lease || null,
    mode: options.mode || LIFETIME_MODES.PREPARED,
    commits: 0,
    phases: { rowRevoked: false, grantRevoked: false },
    inflightPhases: null,
    inflightClientRelease: null,
    clientTrackingReleased: false,
    ..._bindOwnerPhases(tuple.ctmSessionId, options.ownership || tuple, options),
    claims: new Map(),
    attachedClaimId: null,
    adoption: null,
    exitProof: null,
    exitEvents: [],
    observer: null,
    inflightRelease: null,
    filesRemoved: false,
    preserveRequested: false,
    retired: false,
    obligations: [],
  };
}

/**
 * Classify one `onExit` event as an ACTUAL PTY exit proof.
 *
 * A trusted HOSTED spawn must carry an explicitly present `spawnFailed: false` and must not carry
 * `hostClosed`/`killTimedOut`; its `exitSource` may be absent or exactly `eof` (a handed-off PTY's
 * EOF/EIO really does mean PTY closure). A logical host closure, socket failure, kill timeout or an
 * unknown handoff source is UNKNOWN, never a licence to delete files. A direct node-pty `onExit` IS
 * this process's own exit notification, but it must still be an event OBJECT and the caller must have
 * supplied the trusted branch classification explicitly (production callers always know which
 * branch spawned them, so a missing classification is refused rather than reinterpreted).
 * @returns {{proven: boolean, reason: string}}
 */
function classifyLeadRoutePtyExit(event, options = {}) {
  if (typeof options.hosted !== 'boolean') return { proven: false, reason: LIFETIME_CODES.HOST_CLASSIFICATION_MISSING };
  if (!event || typeof event !== 'object') return { proven: false, reason: 'lifetime_exit_event_unknown' };
  if (options.hosted !== true) return { proven: true, reason: 'lifetime_direct_pty_exit' };
  if (!Object.hasOwn(event, 'spawnFailed') || event.spawnFailed !== false) {
    return { proven: false, reason: 'lifetime_exit_not_confirmed' };
  }
  if (event.hostClosed === true) return { proven: false, reason: 'lifetime_host_closed' };
  if (event.killTimedOut === true) return { proven: false, reason: 'lifetime_kill_timed_out' };
  if (event.exitSource !== undefined && event.exitSource !== 'eof') {
    return { proven: false, reason: 'lifetime_exit_source_unknown' };
  }
  return { proven: true, reason: 'lifetime_hosted_pty_exit' };
}

// The ATTACHED claim IS the live surviving host; a PENDING claim is a writer that may
// still publish. Only the latter is an unresolved obligation, and only the former is retired by that host's
// verified exit.
function _pendingClaimCount(record) {
  const attached = record.attachedClaimId;
  const attachedIsPresent = !!attached && record.claims.has(attached);
  return Math.max(0, record.claims.size - (attachedIsPresent ? 1 : 0));
}

function _retireAttachedClaim(record) {
  if (!record.attachedClaimId) return false;
  record.claims.delete(record.attachedClaimId);
  record.attachedClaimId = null;
  return true;
}

function _publicMetadata(record) {
  return {
    ctmSessionId: record.ctmSessionId,
    processGeneration: record.processGeneration,
    providerThreadId: record.providerThreadId,
    carrier: record.carrier,
    fingerprint: record.fingerprint,
    settingsRef: record.settingsRef,
    mode: record.mode,
    committed: record.commits > 0 || record.mode === LIFETIME_MODES.ADOPTED,
    exitProven: !!record.exitProof,
    retired: record.retired === true,
    claims: record.claims.size,
    pendingClaims: _pendingClaimCount(record),
    attached: !!record.attachedClaimId,
    attachedClaimId: record.attachedClaimId,
    filesRemoved: record.filesRemoved,
    preserved: record.preserveRequested === true,
    phases: { rowRevoked: record.phases.rowRevoked, grantRevoked: record.phases.grantRevoked },
    obligations: record.obligations.map((entry) => ({ ...entry })),
  };
}

/**
 * Register the private lifetime record for a FRESH prepared native lead.
 * @returns {{ok:true, capture:object, metadata:object}|{ok:false, reason:string}}
 */
function rememberPreparedLeadRouteLifetime(options = {}) {
  const tuple = _tupleOf(options.sessionId, options.ownership);
  if (!tuple) return { ok: false, reason: LIFETIME_CODES.OWNER_INVALID };
  if (!options.lease || typeof options.lease !== 'object') return { ok: false, reason: LIFETIME_CODES.LEASE_REQUIRED };
  const existing = RECORDS_BY_TOKEN.get(tuple.token);
  if (existing && !_matches(existing, tuple)) return { ok: false, reason: LIFETIME_CODES.TOKEN_REBOUND };
  if (existing) return { ok: true, capture: _captureFor(existing, null, LIFETIME_CAPTURE_KINDS.PREPARE), metadata: _publicMetadata(existing) };
  const record = _createRecord(tuple, { ...options, mode: LIFETIME_MODES.PREPARED });
  RECORDS_BY_TOKEN.set(tuple.token, record);
  return { ok: true, capture: _captureFor(record, null, LIFETIME_CAPTURE_KINDS.PREPARE), metadata: _publicMetadata(record) };
}

/**
 * A READ-ONLY capture of an EXACT existing record: it creates no adoption claim and no
 * resource, so an exit path may hold it for the whole lifetime of the process it describes.
 */
function captureLeadRouteLifetime(sessionId, ownership, options = {}) {
  const tuple = _tupleOf(sessionId, ownership);
  if (!tuple) return { ok: false, reason: LIFETIME_CODES.OWNER_INVALID };
  const record = _exactRecord(tuple);
  if (!record) return { ok: false, reason: LIFETIME_CODES.RECORD_ABSENT };
  return {
    ok: true,
    capture: _captureFor(record, null, options.purpose === 'exit' ? LIFETIME_CAPTURE_KINDS.EXIT : LIFETIME_CAPTURE_KINDS.PREPARE),
    metadata: _publicMetadata(record),
  };
}

/**
 * Claim one adoption attempt.
 *
 * The matching record AND this attempt's own claim are published BEFORE the first await, so:
 *   * every concurrent attempt for the SAME full tuple shares ONE verify (`settingsClient.adopt` /
 *     proxy replay) instead of racing a second one — the coalesced result is also what binds the
 *     ACTUAL adopted lease to the record, never an `options.lease` captured before it resolved;
 *   * a claim that is still pending is VISIBLE while the verification runs, so an attempt that abandons
 *     its own claim can never revoke a grant another pending claim still needs;
 *   * a failed verification clears only this attempt's pending state and is never cached, while
 *     anything already verified stays coalesced;
 *   * a record retired by a confirmed exit refuses the claim outright, and the retired latch is
 *     re-checked AFTER the await.
 * @returns {Promise<{ok:true, capture:object, metadata:object}|{ok:false, reason:string}>}
 */
async function claimLeadRouteAdoption(options = {}) {
  const tuple = _tupleOf(options.sessionId, options.ownership);
  if (!tuple) return { ok: false, reason: LIFETIME_CODES.OWNER_INVALID };
  const existing = RECORDS_BY_TOKEN.get(tuple.token);
  if (existing && !_matches(existing, tuple)) return { ok: false, reason: LIFETIME_CODES.TOKEN_REBOUND };
  const record = existing || _createRecord(tuple, { ...options, mode: LIFETIME_MODES.ADOPTED, lease: options.lease || null });
  if (!existing) RECORDS_BY_TOKEN.set(tuple.token, record);
  if (record.retired || record.exitProof) return { ok: false, reason: LIFETIME_CODES.RECORD_RETIRED };

  claimSequence += 1;
  const claimId = `claim-${claimSequence}`;
  record.claims.set(claimId, { claimId, attached: false });
  const capture = _captureFor(record, claimId, LIFETIME_CAPTURE_KINDS.CLAIM);

  const key = _coalesceKey(tuple);
  if (!record.adoption || record.adoption.key !== key) record.adoption = { key, promise: null };
  if (!record.adoption.promise) {
    // The client-tracking release latch belongs to the ADMISSION ATTEMPT, not to
    // the record — and the settings client publishes ONE lease per `adopt()` call, so a NEW verification is
    // about to obtain its OWN partial lease. The OLD attempt's release is therefore a BARRIER this
    // verification waits behind: `_releaseAbandonedLease` coalesces on `record.inflightClientRelease`, so a
    // fresh verification that ran while that release was in flight would join the OLD release, return, and
    // leak its own lease (the reproduced overlap: firstLeaseReleases=1, secondLeaseReleases=0). The latch is
    // re-armed only AFTER the barrier settles, and a failure the old release recorded keeps its obligation.
    const releaseBarrier = record.inflightClientRelease || null;
    // ONE operation per full tuple. The verify result carries the ACTUAL lease this attempt set is
    // about to attach, so the record never binds a lease the verification did not vouch for.
    record.adoption.promise = Promise.resolve()
      .then(async () => {
        if (releaseBarrier) {
          try { await releaseBarrier; }
          catch (error) {
            // REPORT: the earlier release retained its OWN obligation on the record; waiting for its failure
            // is not swallowing it, and this attempt must still get its own release.
            void error;
          }
        }
        // A host PROVEN gone while we waited is refused BEFORE this attempt borrows
        // anything — the retired/exit-proof latch is re-checked here, not only after the await below.
        if (record.retired || record.exitProof) return { ok: false, reason: LIFETIME_CODES.RECORD_RETIRED };
        record.clientTrackingReleased = false;
        return typeof options.verify === 'function' ? options.verify() : { ok: true };
      })
      .then(
        // A FAILED result is carried through VERBATIM — never normalized down to
        // `{ok:false, reason}` — because the attempt may already hold a partially obtained adopted lease
        // (settings client tracking acquired, proxy replay refused) that only the shared failure path can
        // release. Dropping that lease on the floor was the reproduced leak.
        (result) => (result && typeof result === 'object' ? result : { ok: false, reason: LIFETIME_CODES.ADOPTION_FAILED }),
        (error) => ({ ok: false, reason: LIFETIME_CODES.ADOPTION_VERIFY_FAILED, detail: _detail(error) }),
      );
  }
  const verification = await record.adoption.promise;
  if (!verification || verification.ok !== true) {
    if (record.adoption && record.adoption.key === key) record.adoption = null; // retryable: a fresh verification
    // The attempt may have obtained a lease before the proxy replay refused. That
    // partial resource is carried on the SHARED result and released exactly ONCE — by the LAST claimant,
    // through the same shared abandonment path — with `removeFiles:false` (never a survivor's files or row).
    // `verificationFailed` is what keeps that same path off the GRANT phase. A refused
    // or aborted verification never replayed a grant, so the token this record names still belongs to the
    // SURVIVING host — revoking it is exactly the live failure this package repairs.
    const partialLease = verification.lease || verification.partialLease || options.lease || null;
    const abandoned = await _abandonClaim(record, claimId, { partialLease, verificationFailed: true });
    return {
      ok: false,
      reason: (verification && verification.reason) || LIFETIME_CODES.ADOPTION_FAILED,
      claimDropped: true,
      grantRevoked: abandoned.grantRevoked === true,
      grantRetained: abandoned.grantRetained === true,
      associationRetained: abandoned.associationRetained !== false,
    };
  }
  // The lease that the SHARED verification vouched for; `options.lease` is only a fallback for a
  // caller whose verification does not produce one.
  const verifiedLease = verification.lease || options.lease || null;
  if (record.lease == null && verifiedLease) record.lease = verifiedLease;
  // EVERY claim validates the endpoint against the VERIFIED metadata — not only the
  // first caller's closure. A shared/coalesced verification therefore cannot hand a second attempt a
  // lease for a different endpoint, and an absent endpoint is a refusal rather than a silent pass.
  const verifiedEndpoint = typeof verification.endpoint === 'string' ? verification.endpoint
    : (verifiedLease && typeof verifiedLease.endpoint === 'string' ? verifiedLease.endpoint : null);
  if (typeof options.expectedEndpoint === 'string' && verifiedEndpoint !== options.expectedEndpoint) {
    // The proxy replay for this attempt ALREADY happened, so the mismatch must route
    // through the same shared last-unattached-claim abandonment — the exact replayed grant is revoked only
    // when no pending/attached claimant still needs it, and the durable row/files are never touched. A
    // concurrently valid claimant with the same verified endpoint therefore keeps the shared grant/lease.
    const abandoned = await _abandonClaim(record, claimId, { partialLease: verifiedLease });
    return {
      ok: false,
      reason: 'native_endpoint_changed',
      claimDropped: true,
      grantRevoked: abandoned.grantRevoked === true,
      grantRetained: abandoned.grantRetained === true,
      associationRetained: abandoned.associationRetained !== false,
    };
  }
  if (record.retired || record.exitProof) {
    // The host exited while this verification was in flight. This attempt is refused
    // (never attaches after exit) and its pending claim is settled — which re-evaluates terminal discharge,
    // so a record with nothing else referencing it is released instead of leaking.
    _settlePendingClaim(record, claimId);
    return { ok: false, reason: LIFETIME_CODES.RECORD_RETIRED };
  }
  const metadata = _publicMetadata(record);
  metadata.verifiedEndpoint = verifiedEndpoint;   // PUBLIC metadata only: never a lease handle
  return { ok: true, capture, metadata };
}

// A lease an abandoned/failed claim obtained is released for THIS attempt only — client tracking
// off, files and durable row untouched (an adopted lease names a SURVIVING host's resources).
async function _releaseAbandonedLease(record, lease) {
  if (record.clientTrackingReleased === true) return;
  if (!lease || typeof lease.release !== 'function') return;
  if (record.mode !== LIFETIME_MODES.ADOPTED) return;
  if (record.filesRemoved || record.attachedClaimId || record.claims.size > 0) return;
  // Concurrent failure callers share ONE record, so the client-tracking release is
  // coalesced into a single operation and latched — never one release per claimant. A throw keeps the
  // obligation and the record reachable and is reported, instead of silently dropping an unknown cleanup.
  if (record.inflightClientRelease) return await record.inflightClientRelease;
  record.inflightClientRelease = (async () => {
    try {
      await lease.release({ removeFiles: false });
      record.clientTrackingReleased = true;
    } catch (error) {
      _retainObligation(record, { code: 'abandoned_lease_release_failed', detail: _detail(error) });
      throw error;
    }
  })();
  try {
    return await record.inflightClientRelease;
  } finally {
    record.inflightClientRelease = null;
  }
}

// Drop the association of a record nothing references any more (no claim, no attach, no retained
// obligation, no live observer, no files/exit latch). Another claim's record is never dropped.
function _dropUnreferencedRecord(record) {
  if (!record) return false;
  if (record.claims.size > 0 || record.attachedClaimId || record.observer) return false;
  if (record.obligations.length > 0 || record.filesRemoved || record.exitProof || record.retired) return false;
  if (record.mode !== LIFETIME_MODES.ADOPTED) return false;
  if (RECORDS_BY_TOKEN.get(record.token) === record) {
    RECORDS_BY_TOKEN.delete(record.token);
    return true;
  }
  return false;
}

/**
 * Attach the WINNING claim inside the final current-owner boundary, immediately before the startup
 * reservation is attached. An adopted lease is already committed, so its `commit()` is NEVER called.
 */
function attachLeadRouteAdoptionClaim(capture) {
  const state = _stateFor(capture);
  if (!state || state.kind !== LIFETIME_CAPTURE_KINDS.CLAIM) return false;
  const record = state.record;
  if (record.retired || record.exitProof) return false;
  const claim = record.claims.get(state.claimId);
  if (!claim) return false;
  if (record.attachedClaimId && record.attachedClaimId !== state.claimId) return false;
  claim.attached = true;
  record.attachedClaimId = state.claimId;
  return true;
}

/**
 * SYNCHRONOUS final current-owner boundary for a NEW prepared lease: transfer its files to the
 * live process. Runs the moment `_spawnSessionPty` returns — before the startup reservation exists —
 * because a process may consume its settings even if later setup throws (including an observer install
 * that fails: the COMMIT still happened, so the files are protected and the obligation is reported).
 * @returns {boolean} true when THIS call committed the lease; false for an adopted lease
 */
function commitLeadRouteLifetime(capture) {
  const record = _recordFor(capture);
  if (!record) return false;
  if (record.mode === LIFETIME_MODES.ADOPTED) return false;
  if (!record.lease || typeof record.lease.commit !== 'function') return false;
  const committed = record.lease.commit() === true;
  if (committed) record.commits += 1;
  return committed;
}

/**
 * ONE cohesive synchronous spawn-boundary operation: commit the prepared lease to the
 * live process and install the independent exit observer, in that order, the moment `_spawnSessionPty`
 * returns and BEFORE the startup reservation is constructed. A caller that commits but cannot install an
 * observer still protects the consumed files (the commit already happened) and gets the retained
 * obligation reported.
 * @returns {{committed:boolean, observer:{ok:boolean, reason?:string}}}
 */
function commitAndBindLeadRouteLifetimeToProcess(capture, ptyProcess, options = {}) {
  const committed = commitLeadRouteLifetime(capture);
  const observer = bindLeadRouteLifetimeToProcess(capture, ptyProcess, options);
  if (!observer.ok) {
    // The observer-failure report belongs to the operation that produced it, so a
    // caller needs ONE cohesive call instead of re-implementing the reporting branch. It goes through the
    // caller's own bound diagnostic channel when one is supplied; the record's retained obligation is the
    // durable evidence either way.
    const detail = { reason: String(observer.reason || '').slice(0, 64) };
    if (typeof options.report === 'function') {
      try { options.report('native-lead-exit-observer-unavailable', detail); }
      catch (error) { void error; /* REPORT: a throwing diagnostic channel must not mask the observer failure */ }
    }
  }
  return { committed, observer };
}

/**
 * The PURE final-seam argv rewrite for one captured native owner.
 *
 * This is the only operation on the lease a launcher needs, and it is deliberately pure: it
 * re-locates the caller's effective `--settings` source against the argv that is ACTUALLY being
 * spawned (after every late model/effort/subagent transform), requires the same source the
 * preparation captured, and replaces only those tokens. A source that changed, a released lease or an
 * adopted lease declines with a bounded code instead of guessing.
 */
function applyLeadRouteLifetimeArgs(capture, args) {
  const record = _recordFor(capture);
  if (!record || !record.lease || typeof record.lease.applyToArgs !== 'function') {
    return { ok: false, code: LIFETIME_CODES.LEASE_UNAVAILABLE };
  }
  if (!Array.isArray(args)) return { ok: false, code: LIFETIME_CODES.ARGS_INVALID };
  try {
    const applied = record.lease.applyToArgs(args);
    if (!applied || applied.ok !== true || !Array.isArray(applied.args)) {
      return { ok: false, code: String((applied && applied.code) || 'lifetime_args_rewrite_failed').slice(0, 64) };
    }
    return { ok: true, args: applied.args, inserted: applied.inserted === true };
  } catch (error) {
    return { ok: false, code: String((error && error.code) || 'lifetime_args_rewrite_failed').slice(0, 64) };
  }
}

/**
 * Install the ONE independent exit observer for this exact process.
 *
 * It lives outside the abortable startup reservation: an abort, a kill intent or a destroyed route is
 * not a proof, so the observer — not the reservation — is what eventually releases the files. The
 * binding stores the EXACT process identity it observed: the same adapter is idempotent, a DIFFERENT
 * adapter is refused (fail closed, obligation retained, never claimed as observed), and a caller that
 * cannot say which trusted spawn branch produced this process is refused rather than defaulted to
 * "direct" (which would be a proof nobody established).
 */
function bindLeadRouteLifetimeToProcess(capture, ptyProcess, options = {}) {
  const record = _recordFor(capture);
  if (!record) return { ok: false, reason: LIFETIME_CODES.CAPTURE_INVALID };
  if (typeof options.hosted !== 'boolean') {
    _retainObligation(record, { code: 'observer_host_classification_missing' });
    return { ok: false, reason: LIFETIME_CODES.HOST_CLASSIFICATION_MISSING };
  }
  const hosted = options.hosted;
  if (record.observer) {
    if (record.observer.process === ptyProcess) return { ok: true, dispose: record.observer.dispose, alreadyBound: true, hosted };
    _retainObligation(record, { code: 'observer_process_mismatch' });
    return { ok: false, reason: LIFETIME_CODES.PROCESS_MISMATCH };
  }
  if (!ptyProcess || typeof ptyProcess !== 'object') return { ok: false, reason: LIFETIME_CODES.PROCESS_UNAVAILABLE };
  let subscription = null;
  let disposed = false;
  const disposeSubscription = () => {
    const current = subscription;
    subscription = null;
    try {
      if (current && typeof current.dispose === 'function') current.dispose();
    } catch (error) {
      void error; // expected: disposing an already-closed PTY observer is a no-op; the latch already happened
    }
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    disposeSubscription();
  };
  const handler = (event) => {
    const verdict = classifyLeadRoutePtyExit(event, { hosted });
    if (!verdict.proven) {
      // UNKNOWN (synthetic exit, host death, socket failure, kill timeout, unknown handoff source):
      // retain and REPORT. The observer is kept, and nothing is deleted.
      _retainBounded(record.exitEvents, { reason: verdict.reason, at: Date.now() });
      return;
    }
    // Latch synchronously, dispose ONLY this independent observer, then run the coalesced cleanup with
    // the proof this observer itself established.
    record.exitProof = record.exitProof || { reason: verdict.reason, at: Date.now(), hosted, source: 'observer' };
    dispose();
    void releaseLeadRouteLifetime(capture, { proof: true, reason: 'exit_proof' }).catch(() => undefined);
  };
  try {
    if (typeof ptyProcess.onExit === 'function') {
      // node-pty's `onExit(listener)` returns a disposable; a plain function return is accepted too.
      const returned = ptyProcess.onExit(handler);
      subscription = returned && typeof returned.dispose === 'function' ? returned
        : (typeof returned === 'function' ? { dispose: returned } : null);
    } else if (typeof ptyProcess.on === 'function') {
      // The session-host adapter's event surface (an EventEmitter): the host frames are forwarded
      // verbatim, so the classification above is what decides what they mean.
      ptyProcess.on('exit', handler);
      subscription = {
        dispose: () => {
          try { ptyProcess.removeListener('exit', handler); }
          catch (error) { void error; } // expected: the adapter is already gone
        },
      };
    } else {
      // No observer API on this object at all: the files stay UNKNOWN (no proof is invented) and the
      // obligation is retained/reported exactly like an install that threw.
      _retainObligation(record, { code: 'observer_install_unavailable' });
      return { ok: false, reason: LIFETIME_CODES.OBSERVER_UNAVAILABLE };
    }
  } catch (error) {
    _retainObligation(record, { code: 'observer_install_failed', detail: _detail(error) });
    return { ok: false, reason: LIFETIME_CODES.OBSERVER_FAILED };
  }
  record.observer = { process: ptyProcess, hosted, dispose };
  // The callback may already have fired while we were subscribing — in which case `dispose()` ran with
  // no subscription to release. Only now does it exist, so this is the earliest point at which the
  // API's own subscription object can be released (never a second observer, never a missed one).
  if (record.exitProof || disposed) {
    disposed = true;
    disposeSubscription();
  }
  return { ok: true, dispose, hosted };
}

// One owner phase. A phase is skipped once it has SUCCEEDED, so a retry after a partial failure
// performs only what is still outstanding — and can therefore still reach the file phase.
//
// A phase is ALSO coalesced while it is IN FLIGHT. An owner-only call and a
// file-release call arriving together used to invoke the same row/grant operation twice (two deletes, or
// two revokes), which is exactly the duplicate-owner-phase race the root reproduced. Both callers now
// await the SAME attempt; the in-flight entry is cleared on EVERY outcome (a failed phase stays
// retryable) while success is latched exactly once.
async function _runPhase(record, name, run) {
  if (record.phases[name]) return { ok: true, alreadyDone: true };
  if (!record.inflightPhases) record.inflightPhases = Object.create(null);
  const inFlight = record.inflightPhases[name];
  if (inFlight) return await inFlight;
  if (typeof run !== 'function') return { ok: false, code: `${name}_unavailable` };
  const attempt = (async () => {
    try {
      const result = await run();
      if (result === false) return { ok: false, code: `${name}_refused` };
      record.phases[name] = true;
      return { ok: true };
    } catch (error) {
      _retainObligation(record, { code: `${name}_threw`, detail: _detail(error) });
      return { ok: false, code: `${name}_threw` };
    }
  })();
  record.inflightPhases[name] = attempt;
  try {
    return await attempt;
  } finally {
    if (record.inflightPhases[name] === attempt) delete record.inflightPhases[name];
  }
}

// Every path that removes a PENDING claim re-evaluates terminal discharge once, so a
// record whose files are already gone and whose owner phases are confirmed completes the moment its last
// pending claim settles — without disturbing an attached winner or a still-pending writer.
function _settlePendingClaim(record, claimId) {
  record.claims.delete(claimId);
  return _dischargeIfComplete(record);
}

// A record is TERMINAL only when its files are gone AND every required owner phase is
// confirmed. Kept as one predicate so "files removed" can never be mistaken for "nothing left to do".
function _fullyDischarged(record) {
  return record.filesRemoved === true && record.phases.rowRevoked === true && record.phases.grantRevoked === true;
}

function _dischargeIfComplete(record) {
  if (!_fullyDischarged(record)) return false;
  if (record.claims.size > 0 || record.attachedClaimId) return false;
  if (RECORDS_BY_TOKEN.get(record.token) === record) {
    RECORDS_BY_TOKEN.delete(record.token);
    return true;
  }
  return false;
}

async function _runOwnerPhases(record) {
  const row = await _runPhase(record, 'rowRevoked', record.rowRevoke);
  if (!row.ok) return { ok: false, code: LIFETIME_CODES.OWNER_REVOKE_FAILED, phase: 'row' };
  const grant = await _runPhase(record, 'grantRevoked', record.grantRevoke);
  if (!grant.ok) return { ok: false, code: LIFETIME_CODES.OWNER_REVOKE_FAILED, phase: 'grant' };
  return { ok: true };
}

function _consumed(record) {
  if (record.mode === LIFETIME_MODES.ADOPTED) return true;
  if (record.commits > 0) return true;
  try {
    return typeof record.lease?.isCommitted === 'function' && record.lease.isCommitted() === true;
  } catch {
    // An unreadable commit state is UNKNOWN, and unknown is retention, never removal.
    return true;
  }
}

async function _releaseFiles(record) {
  const lease = record.lease;
  if (!lease || typeof lease.release !== 'function') return { ok: true, filesRemoved: false, note: 'no_lease' };
  // An adopted lease names files a LIVE host already uses, so removal is the explicit
  // `removeFiles:true` path; a prepared lease owns its own guarded cleanup.
  if (record.mode === LIFETIME_MODES.ADOPTED) return await lease.release({ removeFiles: true });
  return await lease.release();
}

/**
 * The one file-removal gate. `proof === true` must mean "a confirmed ACTUAL PTY exit is latched",
 * never "a handler ran" or "a rollback decided to clean up".
 */
async function _releaseRecord(record, options) {
  if (options.preserveFiles === true) {
    // Explicit "keep everything" (a surviving host on shutdown): nothing is revoked and nothing is
    // deleted, and the association stays OPEN so a later proven exit can still complete the cleanup.
    record.preserveRequested = true;
    return { ok: true, filesRetained: true, ownerRetained: true, associationRetained: true, nonTerminal: true };
  }
  // file removal requires the RECORD's own latched proof — set
  // only by a validated full actual event (the independent observer, or the production factory's
  // classification of a real handler event). The caller's boolean is never the truth. The latch is read
  // FRESH *after* the owner phases below, because an exit that arrives while they are in flight must still
  // authorize the cleanup this release performs (the cached-at-entry read was the reproduced loss).
  const owner = await _runOwnerPhases(record);
  const proof = record.exitProof !== null;
  if (!owner.ok) {
    _retainObligation(record, { code: 'owner_revoke_failed', phase: owner.phase, settingsRef: record.settingsRef });
    if (_consumed(record)) {
      // A CONSUMED process may still be running on these files: retain them and keep the association open
      // so a retry (or the real exit proof) can still complete the phases that are outstanding.
      return { ok: false, code: LIFETIME_CODES.OWNER_REVOKE_FAILED, phase: owner.phase, filesRetained: true, associationRetained: true };
    }
    // UNCONSUMED: no process can need these files (the spawn never happened), so the file phase still
    // completes and the caller keeps its own lost-ACK / proxy-revoke obligation for the token — but the
    // record is retained until the outstanding phase is confirmed, never dropped on the strength of
    // the file phase alone.
    const files = await _releaseFiles(record);
    if (!files || files.ok !== true) {
      _retainObligation(record, { code: (files && files.code) || 'file_release_failed', settingsRef: record.settingsRef });
      return { ok: false, code: (files && files.code) || LIFETIME_CODES.FILE_RELEASE_FAILED, phase: owner.phase, filesRetained: true, associationRetained: true };
    }
    record.filesRemoved = true;
    return {
      ok: false,
      code: LIFETIME_CODES.OWNER_REVOKE_FAILED,
      filesRemoved: true,
      ownerRevoked: false,
      ownerPhase: owner.phase,
      ownerPhasesOutstanding: true,
      associationRetained: true,
    };
  }
  if (!proof && _consumed(record)) {
    // The owner is revoked, but a CONSUMED process may still be running: its files are retained and the
    // association stays open (non-terminal) so the real exit proof can still remove them.
    return { ok: true, ownerRevoked: true, filesRetained: true, associationRetained: true, unproven: true };
  }
  let outcome;
  try {
    // The file phase is skipped when the files are ALREADY gone — a retry that is
    // completing an outstanding owner phase must not run the lease's cleanup a second time.
    outcome = record.filesRemoved === true ? { ok: true, filesRemoved: true, alreadyGone: true } : await _releaseFiles(record);
  } catch (error) {
    outcome = { ok: false, code: LIFETIME_CODES.FILE_RELEASE_FAILED, detail: _detail(error) };
  }
  if (!outcome || outcome.ok !== true) {
    _retainObligation(record, { code: (outcome && outcome.code) || 'file_release_failed', settingsRef: record.settingsRef });
    return { ok: false, code: (outcome && outcome.code) || LIFETIME_CODES.FILE_RELEASE_FAILED, ownerRevoked: true, filesRetained: true, associationRetained: true };
  }
  if (outcome.filesRemoved !== true) {
    // NO lease (or a lease that reported nothing removed) means the file obligation is
    // UNKNOWN — the association is retained and reported rather than being retired on a false success, so a
    // later verified pass can still finish the file phase.
    _retainObligation(record, { code: 'file_obligation_unknown', settingsRef: record.settingsRef });
    return { ok: false, code: 'lifetime_file_obligation_unknown', ownerRevoked: true, filesRetained: true, associationRetained: true };
  }
  record.filesRemoved = true;
  if (proof) record.retired = true;
  // Completing a verified exit RETIRES this host's attached claim — the attached claim
  // IS that process, and it is gone. Genuinely PENDING claims keep their own causal fence until they settle,
  // so this is never a blanket clear and a stale attempt still cannot attach afterwards (the retired latch).
  if (proof) _retireAttachedClaim(record);
  // The association is released only when the record is FULLY DISCHARGED (files gone AND every
  // owner phase confirmed) and nothing else references it. A record whose files are gone but whose phase is
  // still outstanding is RETAINED, so a later retry completes exactly the remaining phase instead of
  // reporting a false full success.
  const discharged = _dischargeIfComplete(record);
  return {
    ok: true,
    filesRemoved: outcome.filesRemoved !== false,
    ownerRevoked: true,
    associationRetained: !discharged,
    ownerPhasesOutstanding: !(record.phases.rowRevoked && record.phases.grantRevoked),
  };
}

/**
 * Explicit cleanup intent for one captured owner.
 *
 * `proof: true` — a confirmed actual exit is latched: owner phases run, files are removed, the record
 * retires. `proof: false`/absent — owner phases run (idempotently), consumed files are RETAINED and the
 * association stays open. `preserveFiles: true` — nothing is touched at all (shutdown survivors).
 * Coalesced, idempotent and RETRYABLE: the terminal latch is "the files are actually gone", and a
 * failed attempt leaves its obligation in place for a caller-driven retry.
 */
async function releaseLeadRouteLifetime(capture, options = {}) {
  const record = _recordFor(capture);
  if (!record) return { ok: false, code: LIFETIME_CODES.CAPTURE_INVALID };
  // "the files are gone" is NOT terminal on its own — an outstanding owner phase must
  // still be reachable. Only a fully discharged record short-circuits.
  if (_fullyDischarged(record)) return { ok: true, filesRemoved: true, alreadyReleased: true, associationRetained: RECORDS_BY_TOKEN.get(record.token) === record };
  if (record.inflightRelease) return await record.inflightRelease;
  const attempt = _releaseRecord(record, options);
  record.inflightRelease = attempt;
  try {
    return await attempt;
  } finally {
    // Cleared on EVERY outcome: a completed attempt is idempotent through `filesRemoved`, and a failed
    // one must be retryable rather than ever returning a cached rejection.
    record.inflightRelease = null;
  }
}

/**
 * Drop ONLY this attempt's adoption claim. Never a generic row-deleting revoke: the
 * original durable token row and every survivor file stay exactly where they are. Only when nothing
 * else references the record — no pending claim, no attached claim — may the replayed proxy GRANT be
 * revoked (and then only the exact replay grant, never the durable row, never the files). An
 * unattached adopted lease may additionally release its CLIENT-SIDE tracking with
 * `release({removeFiles:false})`, which is precisely "stop tracking, keep the files".
 */
/**
 * The ONE shared "this attempt gives up its claim" operation.
 *
 * It removes ONLY this claim. While another pending/attached claimant still needs the shared grant the grant
 * is retained. When this was the LAST reference:
 *   * a TERMINAL record (proven exit / fully discharged phases) simply completes — no phase is replayed, no
 *     `grantRevoked` latch is re-armed, and no `release({removeFiles:false})` runs against files that are
 *     already gone (a normal buffered exit followed by a stale abandonment leaves no tombstone);
 *   * otherwise the exact newly replayed grant is revoked once and the attempt's partial lease releases its
 *     CLIENT tracking once (`removeFiles:false`): a survivor's files and its durable row are never touched.
 * A failed cleanup keeps its obligation and stays reachable for a caller-driven retry.
 *
 * `verificationFailed: true` marks the ONE caller that is NOT "this attempt replayed a
 * grant" — a refused or aborted verification. The terminal/attached guards above keep their meaning; for
 * the LAST claimant the GRANT phase is then skipped entirely and the borrowed partial lease releases its
 * client tracking exactly once, so a failed adoption can never unauthenticate the survivor it borrowed
 * from. Every other caller keeps the base cleanup bit-for-bit.
 */
async function _abandonClaim(record, claimId, { partialLease = null, verificationFailed = false } = {}) {
  const claim = record.claims.get(claimId);
  if (claim) record.claims.delete(claimId);
  if (record.attachedClaimId === claimId) record.attachedClaimId = null;
  const stillReferenced = record.claims.size > 0 || !!record.attachedClaimId;
  if (stillReferenced) {
    return { ok: true, claimDropped: true, grantRetained: true, grantRevoked: false, filesRetained: true, associationRetained: true };
  }
  if (record.retired || record.exitProof || _fullyDischarged(record)) {
    const discharged = _dischargeIfComplete(record);
    return { ok: true, claimDropped: true, terminal: true, discharged, associationRetained: !discharged };
  }
  if (verificationFailed === true) {
    // No grant phase, no row phase — this attempt borrowed the survivor's identity and never
    // created that grant. Only the partial client-side tracking it obtained is released, exactly once.
    // The lease released here is ONLY the one THIS failed verification carried (`partialLease`): the
    // record's own `record.lease` belongs to an EARLIER, possibly still-live attempt, and reusing it would
    // release tracking this attempt never obtained.
    try { await _releaseAbandonedLease(record, partialLease); }
    catch (error) {
      void error; // REPORT: `_releaseAbandonedLease` retained the obligation (and the record), so the failure stays observable
      return { ok: false, code: 'lifetime_client_release_failed', claimDropped: true, verificationFailed: true,
        grantRevoked: false, grantRetained: true, filesRetained: true, associationRetained: true };
    }
    // Nothing else references an unattached adopted record, so its association goes: the NEXT attempt must
    // start from a FRESH record (and a fresh release latch) instead of inheriting a released one. The cached
    // `record.adoption` is deliberately NOT cleared here — it belongs to whoever started it.
    const dropped = _dropUnreferencedRecord(record);
    return { ok: true, claimDropped: true, verificationFailed: true, grantRevoked: false, grantRetained: true,
      filesRetained: true, associationRetained: !dropped };
  }
  const grant = await _runPhase(record, 'grantRevoked', record.grantRevoke);
  if (!grant.ok) {
    _retainObligation(record, { code: 'grant_revoke_failed' });
    return { ok: false, code: LIFETIME_CODES.GRANT_REVOKE_FAILED, claimDropped: true, filesRetained: true, associationRetained: true };
  }
  try { await _releaseAbandonedLease(record, partialLease || record.lease); }
  catch (error) {
    void error; // REPORT: the obligation retained above keeps the record reachable and the failure observable
    return { ok: false, code: 'lifetime_client_release_failed', claimDropped: true, filesRetained: true, associationRetained: true };
  }
  // A re-replay needs the cached verification and the grant latch cleared together, so a later
  // claim cannot come back with a "successful" verification whose grant no longer exists.
  record.adoption = null;
  record.phases.grantRevoked = false;
  _dropUnreferencedRecord(record);
  return { ok: true, claimDropped: true, grantRevoked: true, grantRetained: false, filesRetained: true, associationRetained: true };
}

async function abandonLeadRouteAdoption(capture) {
  const state = _stateFor(capture);
  if (!state || state.kind !== LIFETIME_CAPTURE_KINDS.CLAIM) return { ok: false, code: LIFETIME_CODES.CAPTURE_NOT_A_CLAIM };
  return await _abandonClaim(state.record, state.claimId);
}

/**
 * OWNER-ONLY operation. Runs this record's row/grant phases and NOTHING else: no file
 * phase and no callback into the public revoker. Every native caller — the public sync/async revokers
 * included — routes through here, so the phase bookkeeping is latched exactly once, a failed row phase
 * never lets the grant phase run (which is what keeps a failed prior owner visible to the next attempt),
 * and no path can double-delete a durable row.
 */
async function revokeLeadRouteLifetimeOwner(capture) {
  const record = _recordFor(capture);
  if (!record) return { ok: false, code: LIFETIME_CODES.CAPTURE_INVALID };
  const outcome = await _runOwnerPhases(record);
  if (!outcome.ok) {
    return { ok: false, code: outcome.code, phase: outcome.phase, filesRemoved: record.filesRemoved === true, associationRetained: true };
  }
  // Once the LAST owner phase is confirmed, a record whose files are already gone is
  // fully discharged and its pending association is released — no tombstone, and the capture stays a
  // harmless idempotent no-op afterwards. A record whose files are still present is untouched: a live host
  // keeps its owner.
  const discharged = _dischargeIfComplete(record);
  return {
    ok: true,
    filesRemoved: record.filesRemoved === true,
    ownerRevoked: true,
    discharged,
    associationRetained: !discharged,
  };
}

/**
 * The production-used cleanup FACTORY.
 *
 * The caller invokes it BEFORE it installs its final exit handler, so the EXACT owner, the private
 * resource association and the TRUSTED host classification are all captured up front. The returned
 * `cleanup(fullEvent)` is the single entry point those handlers call — with the FULL event object —
 * before any `_isShuttingDown`/parking early return.
 *
 * Because removal is gated on the classification of THAT event (or on an already-latched observer
 * proof), a hosted synthetic/unknown event can revoke the exact grant/row but can never delete the
 * files of a live host, and a handler that runs without any event at all degrades to the same
 * conservative "revoke, retain files" outcome.
 *
 * The returned object carries public metadata only: no record, no lease, no handle.
 */
function createNativeLeadRouteCleanup(request = {}) {
  // This leaf must never require the launcher or reach a global service. The ONE
  // thing it cannot know is how a non-native (legacy/routed) owner is revoked, so the caller supplies
  // that as an explicit callback; a MISSING callback is a typed unknown, never a silent success.
  const { sessionId, ownership, hosted, revokeOwnerWithoutRecord = null } = request;
  const tuple = _tupleOf(sessionId, ownership);
  const record = tuple ? _exactRecord(tuple) : null;
  const capturedOwnership = ownership && typeof ownership === 'object' ? { ...ownership } : null;
  const classificationKnown = typeof hosted === 'boolean';
  return {
    sessionId: sessionId == null ? null : String(sessionId),
    ownership: capturedOwnership,
    hosted: classificationKnown ? hosted : null,
    hasPrivateRecord: !!record,
    /**
     * @param {object} event the FULL exit event the handler received (or `null` when it has none)
     * @returns {Promise<{ok:boolean, filesRemoved:boolean, ownerRevoked:boolean, reason:string}>}
     */
    async cleanup(event, options = {}) {
      const verdict = classifyLeadRoutePtyExit(event, { hosted: classificationKnown ? hosted : undefined });
      if (record) {
        if (verdict.proven) {
          record.exitProof = record.exitProof || { reason: verdict.reason, at: Date.now(), hosted, source: options.source || 'final_handler' };
        }
        const outcome = await releaseLeadRouteLifetime(_captureFor(record, null, LIFETIME_CAPTURE_KINDS.EXIT), {
          proof: verdict.proven,
          reason: options.reason || verdict.reason,
        });
        return { ...outcome, reason: options.reason || verdict.reason };
      }
      // No private record: legacy bearer, routed-primary, Codex, or an exit after a verified cleanup.
      // Only the EXACT captured owner is revoked — there are no native files to touch — and the exact
      // legacy revoker is the caller's, never a module-level lookup.
      if (!capturedOwnership || !capturedOwnership.token) {
        return { ok: true, ownerRevoked: false, filesRemoved: false, reason: 'no_owner_captured' };
      }
      if (typeof revokeOwnerWithoutRecord !== 'function') {
        return { ok: false, code: 'lifetime_legacy_revoker_missing', ownerRevoked: false, filesRemoved: false, reason: 'missing_legacy_revoker' };
      }
      let ownerRevoked = false;
      try { ownerRevoked = (await revokeOwnerWithoutRecord(capturedOwnership, verdict)) === true; }
      catch (error) { void error; /* REPORT: a throwing legacy revoke is a failed revoke, reported through the typed result below */ }
      return { ok: ownerRevoked, ownerRevoked, filesRemoved: false, reason: verdict.reason, noPrivateRecord: true };
    },
  };
}

/**
 * OWNER-ONLY convenience wrapper for a captured owner. It revokes the exact row/grant
 * phases of a native record — never the files, because files require the record's own latched exit proof
 * (which the exit handlers obtain through the orchestration factory in lead-route-launch). For a
 * non-native owner it calls the caller's exact revoker, and a MISSING revoker is a typed refusal rather
 * than a silent success.
 */
async function revokeCapturedLeadRouteOwner(sessionId, ownership, options = {}) {
  const tuple = _tupleOf(sessionId, ownership);
  const record = tuple ? _exactRecord(tuple) : null;
  if (record) {
    const capture = _captureFor(record, null, LIFETIME_CAPTURE_KINDS.EXIT);
    const owner = await revokeLeadRouteLifetimeOwner(capture);
    return owner.ok === true;
  }
  if (typeof options.revokeOwnerWithoutRecord !== 'function') return false;
  try { return (await options.revokeOwnerWithoutRecord({ ...ownership })) === true; }
  catch (error) { void error; /* REPORT: the legacy revoke failed; its own caller reports the bounded reason */ return false; }
}

/**
 * Server-shutdown helper: the ONE place that knows the required order.
 *
 * `client.close()` waits on the pool's ORIGINAL promises, so it is STARTED first, the pool is then
 * asked to stop and joined, and only then is the client's own close awaited and drained. Every
 * failure — a SYNCHRONOUS throw from invoking close/drain, or a rejected promise — produces explicit
 * UNKNOWN evidence in the returned `obligations`; an empty list therefore always means "nothing was
 * reported", never "a catch swallowed a failure and everything was clean".
 *
 * This helper is deliberately separate from the DB-owner `workers` verdict: native obligations are
 * reported as their own structured result and never counted as a database worker.
 * @returns {Promise<{ok:boolean, pool:object, client:object, obligations:Array<object>}>}
 */
async function closeNativeLeadResources(request = {}) {
  const { settingsClient = null, launchPlanPool = null, reason = 'close', report = null } = request;
  const obligations = [];
  const note = (entry) => {
    _retainBounded(obligations, entry, obligations.length + 1);
    if (typeof report === 'function') {
      try { report('native-lead-shutdown-obligation', entry); }
      catch (error) { void error; } // REPORT: a throwing observer must never abort the shutdown sequence
    }
    return entry;
  };

  // 1. START the client's cancellation (never awaited before the pool is asked to stop).
  //
  // An ABSENT client is NORMAL — the lazy native client is only ever constructed
  // when a native lead is actually prepared, so an ordinary server shutdown must not report it as an
  // obligation. A client that IS provided but cannot be closed is a typed unknown instead.
  let clientClose = null;
  let clientProvided = false;
  if (settingsClient === null || settingsClient === undefined) {
    clientProvided = false;
  } else if (typeof settingsClient.close === 'function') {
    clientProvided = true;
    try {
      // The rejection is OBSERVED IMMEDIATELY — both handlers are attached before this promise is
      // set aside, so a deferred pool join can never turn it into an unhandled rejection.
      const started = Promise.resolve(settingsClient.close()).then(
        (value) => ({ state: 'fulfilled', value }),
        (error) => ({ state: 'rejected', error }),
      );
      clientClose = started;
    } catch (error) {
      note({ phase: 'client-close-invocation', code: 'native_client_close_threw', detail: _detail(error) });
      clientClose = null;
    }
  } else {
    clientProvided = true;
    note({ phase: 'client-close', code: 'native_client_close_malformed' });
  }

  // 2. Ask the pool to stop the writers the client is waiting on, and JOIN it.
  const pool = { ok: true, code: '', detail: '' };
  if (launchPlanPool && typeof launchPlanPool.close === 'function') {
    try { await launchPlanPool.close(); }
    catch (error) {
      pool.ok = false;
      pool.code = 'launch_plan_pool_close_failed';
      pool.detail = _detail(error);
      note({ phase: 'pool-close', code: pool.code, detail: pool.detail });
    }
  }

  // 3. Await the client's own close, then drain its retained obligations.
  const client = { ok: true, code: '', detail: '', obligations: 0, provided: clientProvided };
  if (clientClose) {
    const settled = await clientClose;
    if (settled.state === 'rejected') {
      client.ok = false;
      client.code = 'native_client_close_failed';
      client.detail = _detail(settled.error);
      note({ phase: 'client-close', code: client.code, detail: client.detail });
    } else {
      const result = settled.value;
      if (result && Array.isArray(result.obligations)) {
        client.obligations = result.obligations.length;
        for (const entry of result.obligations) note({ phase: 'client-close', ...(entry && typeof entry === 'object' ? entry : { code: String(entry) }) });
      }
      if (result && result.ok === false) note({ phase: 'client-close', code: 'native_client_reported_unproven_cleanup' });
    }
  }
  if (clientProvided && settingsClient && typeof settingsClient.drain === 'function') {
    try {
      const drained = await settingsClient.drain();
      if (drained && Array.isArray(drained.obligations)) {
        client.obligations += drained.obligations.length;
        for (const entry of drained.obligations) note({ phase: 'client-drain', ...(entry && typeof entry === 'object' ? entry : { code: String(entry) }) });
      }
      if (drained && drained.ok === false) note({ phase: 'client-drain', code: 'native_client_drain_reported_unproven_cleanup' });
    } catch (error) {
      client.ok = false;
      client.code = client.code || 'native_client_drain_failed';
      client.detail = _detail(error);
      note({ phase: 'client-drain', code: client.code, detail: client.detail });
    }
  }

  // 4. the private RECORDS still holding an unresolved obligation — a pending claim
  // (a writer that may still publish), a retained file obligation, an owner phase that never confirmed —
  // are reported together with the client drain, as bounded metadata. A healthy committed/adopted SURVIVOR
  // is not an error: it is listed separately, and a note resolved earlier in this call is not a current
  // failure (only the retained obligation/record sets decide `unknown`).
  const retainedRecords = [];
  const survivorRecords = [];
  for (const record of RECORDS_BY_TOKEN.values()) {
    const metadata = _publicMetadata(record);
    const phasesOutstanding = !(metadata.phases.rowRevoked && metadata.phases.grantRevoked);
    // A healthy ATTACHED adopted survivor is not an unknown — only a genuinely PENDING
    // claim (a writer that may still publish), a retained obligation or a failed/unknown phase is.
    const unresolved = metadata.obligations.length > 0 || metadata.pendingClaims > 0 || (metadata.filesRemoved === true && phasesOutstanding);
    if (unresolved) retainedRecords.push(metadata);
    else if (metadata.filesRemoved !== true) survivorRecords.push(metadata);
  }
  const unknown = obligations.length > 0 || retainedRecords.length > 0;
  return {
    ok: pool.ok && client.ok && !unknown,
    reason: String(reason || 'close'),
    pool,
    client,
    obligations,
    records: {
      retained: retainedRecords.slice(0, MAX_RETAINED_OBLIGATIONS),
      retainedCount: retainedRecords.length,
      survivors: survivorRecords.slice(0, MAX_RETAINED_OBLIGATIONS),
      survivorCount: survivorRecords.length,
    },
    // Bounded, structured observability for the caller's own report — never a claim that a caught
    // failure meant "clean".
    report: { obligations: obligations.length, records: retainedRecords.length, survivors: survivorRecords.length, unknown },
  };
}

/**
 * Invoke a factory capture's cleanup from a final exit handler without the handler having to null-check
 * it (a worker/non-lead session has no factory at all).
 *
 * The cleanup is contractually throw-free (every phase catches and reports its own failure), and its
 * OUTCOME is always RETURNED to the caller — a failure here is never silently discarded. The one catch
 * below is therefore a defensive boundary around an unexpected throw, reported as a typed result and
 * forwarded to the caller's own `report` observer when it supplies one, so an exit handler can never
 * reject into the shutdown path while an unexpected failure still becomes visible.
 */
async function runLeadRouteLifetimeCleanup(factory, event, options = {}) {
  if (!factory || typeof factory.cleanup !== 'function') {
    return { ok: true, skipped: true, reason: 'no_lifetime_cleanup' };
  }
  try {
    return await factory.cleanup(event, options);
  } catch (error) {
    const failure = { ok: false, code: 'lifetime_cleanup_threw', detail: _detail(error) };
    if (typeof options.report === 'function') {
      try { options.report('native-lead-lifetime-cleanup-threw', failure); }
      catch (reportError) { void reportError; /* expected: a throwing observer must not mask the failure it was told about */ }
    }
    return failure;
  }
}

// Metadata-only lookup, for diagnostics/tests. Handles never leave this module.
function getLeadRouteLifetimeMetadata(ownership, sessionId) {
  const tuple = _tupleOf(sessionId, ownership);
  const record = tuple ? RECORDS_BY_TOKEN.get(tuple.token) : null;
  if (!record) return null;
  return _matches(record, tuple) ? _publicMetadata(record) : null;
}

// Number of live associations (diagnostics only; never authority). A completed lifetime removes its own
// association, so this returns to its baseline instead of growing a dead-host history.
function leadRouteLifetimeCount() {
  return RECORDS_BY_TOKEN.size;
}

module.exports = {
  LIFETIME_MODES,
  LIFETIME_CAPTURE_KINDS,
  LIFETIME_CODES,
  classifyLeadRoutePtyExit,
  createNativeLeadRouteCleanup,
  revokeLeadRouteLifetimeOwner,
  commitAndBindLeadRouteLifetimeToProcess,
  rememberPreparedLeadRouteLifetime,
  captureLeadRouteLifetime,
  claimLeadRouteAdoption,
  attachLeadRouteAdoptionClaim,
  commitLeadRouteLifetime,
  applyLeadRouteLifetimeArgs,
  bindLeadRouteLifetimeToProcess,
  releaseLeadRouteLifetime,
  abandonLeadRouteAdoption,
  revokeCapturedLeadRouteOwner,
  runLeadRouteLifetimeCleanup,
  closeNativeLeadResources,
  getLeadRouteLifetimeMetadata,
  leadRouteLifetimeCount,
  _internals: { RECORDS_BY_TOKEN },
};
