'use strict';
const S = require('../state');
const psafeGeneration = require('./01-safe-generation');
const DIAGNOSTIC_LIMIT = 256;
const MAX_PENDING_PER_SESSION = 32;
const POST_MODEL_SWITCH_SOURCE = 'hook:PostModelSwitch';
const MODEL_SWITCH_EVENT_KEY = 'model_switch_event';
const TERMINAL_GENERATION_INVALID_CODE = 'coding_model_generation_invalid';



function createCodingSessionModelRuntime({
  getSession, requestOwner, broadcast = () => {}, reportDiagnostic = () => {}, onNativeSelection = () => {},
  dbModule, now = Date.now, persistSwitchEvent, persistLaunchModelPin, readLaunchModelPin = () => null, leadLaunchRecord = { reconcileTurn: () => {} },
} = {}) {
  if (typeof getSession !== 'function') throw new TypeError('getSession is required');
  const queues = new Map();
  const diagnostics = new Map();
  const sendOwnerRequest = typeof requestOwner === 'function' ? requestOwner : dbModule && typeof dbModule.getDbPath === 'function'
    ? (op, payload) => S.requestOnActiveDbOwner(dbModule.getDbPath(), op, payload)
    : () => Promise.reject(new Error('requestOwner or dbModule is required'));
  /*
   * The durable native-switch receipt writer. The server wires this to its EXISTING domain-routed
   * `runDbMutation` → `addSessionDiagnostic` op — this runtime never talks to
   * a raw synchronous db export, and a runtime constructed without the seam reports an explicit
   * audit failure instead of silently pretending the evidence was persisted.
   */
  const writeSwitchEvent = typeof persistSwitchEvent === 'function'
    ? persistSwitchEvent
    : () => Promise.reject(new Error('persistSwitchEvent is not wired'));
  // The durable LEAD MODEL PIN writer, wired like `writeSwitchEvent` to the
  // server's domain-routed `runDbMutation` ops — an ENHANCEMENT, not the evidence path.
  const writeLaunchModelPin = typeof persistLaunchModelPin === 'function'
    ? persistLaunchModelPin
    : () => Promise.resolve(0);

  function diagnostic(reason, sessionId, detail = '') {
    const key = `${reason}:${sessionId}`;
    if (diagnostics.has(key)) return;
    diagnostics.set(key, true);
    while (diagnostics.size > DIAGNOSTIC_LIMIT) diagnostics.delete(diagnostics.keys().next().value);
    try { reportDiagnostic({ reason, sessionId: String(sessionId || '').slice(0, 64), detail: String(detail || '').slice(0, 200) }); }
    catch (error) { console.error(`[coding-session-model] diagnostic sink failed: ${psafeGeneration.cleanError(error)}`); }
  }

  // Built AFTER both collaborators it captures, never by hoisting: mismatch goes through raw `reportDiagnostic`, NOT `diagnostic` (process-lifetime dedupe).
  const launchModelPin = S.createLaunchModelPinRecorder({ diagnostic, persist: writeLaunchModelPin, readPin: readLaunchModelPin, reportDiagnostic });

  function isCurrent(session, owner) {
    const live = getSession(owner.ctmSessionId);
    return live === session && psafeGeneration.sameOwner(psafeGeneration.snapshot(live, owner.agentType), owner);
  }

  /*
   * Owner-scoped observation health.
   *
   * The record is keyed by the ACTUAL session object AND the EXACT owner, so:
   *   - a replaced object (even one with identical fields) cannot borrow the previous object's health;
   *   - a different owner (a moved thread/generation) reads as an explicit unknown instead of
   *     inheriting the old owner's receipt;
   *   - an old context can never publish a stale failure onto a replacement owner.
   *
   * `evidence` is the accumulated "usable same-owner facts were actually processed" flag (fed only by
   * ACKed pages / valid non-scanner reads), `blocker` is the collector blocker (scan_partial /
   * provider_read_failed) which a transient store/queue error or a successful hook may NOT clear.
   */
  const observationHealth = new WeakMap();

  function freshHealthRecord(owner) {
    return { owner, status: 'unavailable', reason: null, lastSuccessRevision: null, evidence: false, blocker: null, sourceBinding: null };
  }

  function healthRecord(session, owner) {
    const current = observationHealth.get(session) || null;
    return current && psafeGeneration.sameOwner(current.owner, owner) ? current : freshHealthRecord(owner);
  }

  function healthRecordExists(session, owner) {
    const current = observationHealth.get(session) || null;
    return !!current && psafeGeneration.sameOwner(current.owner, owner);
  }

  function healthIsEqual(left, right) {
    return left.status === right.status && left.reason === right.reason
      && left.lastSuccessRevision === right.lastSuccessRevision && psafeGeneration.sameOwner(left.owner, right.owner);
  }

  // The private currentness proof, re-checked IMMEDIATELY before any private health mutation/broadcast.
  function fenceHolds(fence) {
    if (typeof fence !== 'function') return true;
    try { return fence() === true; } catch { return false; }
  }

  /*
   * Publish a SEMANTIC health change. An equal state writes nothing and broadcasts nothing (an
   * unchanged projection must not force a repeated broadcast or a memo miss), and a failing private
   * currentness proof publishes nothing at all — not even a stale failure.
   */
  function publishHealth(session, owner, patch, fence) {
    if (!session || typeof session !== 'object' || !owner) return false;
    /*
     * The caller's private predicate is NOT sufficient. A failure classified
     * during an await can arrive after the session object or its owner moved, and an ordinary
     * (legacy/hook/hydrate) caller passes no predicate at all — so the LIVE ownership proof is re-proven
     * here, immediately before the WeakMap mutation and the broadcast. An old object/owner can therefore
     * never publish health, and never broadcast, for a replacement.
     */
    if (!isCurrent(session, owner)) return false;
    if (!fenceHolds(fence)) return false;
    const before = healthRecord(session, owner);
    const next = { ...before, ...patch, owner };
    observationHealth.set(session, next);
    if (healthIsEqual(before, next)) return false;
    try { broadcast(session); } catch (error) { diagnostic('broadcast-failed', owner.ctmSessionId, psafeGeneration.cleanError(error)); }
    return true;
  }

  function nativeAgentFor(session) {
    const agentType = S.detectAgentType(session?.cmd || '');
    return agentType && S.NATIVE_AGENT_TYPES.has(agentType) ? agentType : null;
  }

  /*
   * a LIVE OpenCode 1.x tab that has not received its first prompt genuinely has no model owner —
   * OpenCode creates its provider session (and therefore CTM's owner tuple) only on the first prompt.
   * `owner_unavailable` is true there but unhelpful, so this distinct reason says what is actually
   * happening. The scope is deliberately narrow: an OpenCode tab with a RUNNING process (a
   * `ptyProcess` that is not a parked/`_restoreDeferred` placeholder). A parked OpenCode tab, an
   * OpenCode tab with no process, every other native agent and the known-owner-without-a-health-record
   * case all keep the established `owner_unavailable`: a LIVE dsh (DeepSeek Harness) session — a childless ACP child (`_acpProcess`, never a `ptyProcess`) — reports `dsh_presession` too.
   */
  function nullOwnerHealthReason(session, agentType) {
    const live = !!session?.ptyProcess && session._restoreDeferred !== true, acp = !!session?._acpProcess && session._restoreDeferred !== true;
    return agentType === 'dsh' ? (acp ? 'dsh_presession' : 'owner_unavailable') : agentType === 'opencode' && live ? 'opencode_presession' : 'owner_unavailable';
  }

  // The CANONICAL owner, and the only live owner source: never a stored generation, a launch-plan
  // counter, a linked transcript list or a caller-supplied field.
  function canonicalOwnerOf(session) {
    const agentType = nativeAgentFor(session);
    return agentType ? psafeGeneration.snapshot(session, agentType) : null;
  }

  /*
   * Is this durable state USABLE evidence?
   *
   * A well-formed ledger state of the right owner is not enough: the count may only be fed by a state
   * the existing validator accepts AND that actually carries a model fact. A selection alias/policy
   * counts even when there is no concrete headline (compatibilityModelFact is headline-oriented), which
   * is why the selection slot is inspected directly as well.
   */
  function stateHasUsableFact(state) {
    if (!S.validateModelState(state)) return false;
    if (S.compatibilityModelFact(state)) return true;
    const selection = state.selection;
    if (!selection || typeof selection !== 'object' || Array.isArray(selection)) return false;
    if (typeof selection.value !== 'string' || !selection.value) return false;
    return selection.selectionKind === 'alias' || selection.selectionKind === 'policy';
  }

  // A store reply is usable only when its own owner tuple is EXACTLY this owner and the state validates.
  function storeReplyUsable(state, owner) {
    return !!state && typeof state === 'object' && psafeGeneration.sameOwner(state, owner) && !!S.validateModelState(state);
  }

  function coverageIsPartial(coverage) {
    if (!coverage || typeof coverage !== 'object') return false;
    if (coverage.workRemaining === true || coverage.waitingForAppend === true) return true;
    if (coverage.blockedReason !== null && coverage.blockedReason !== undefined) return true;
    return ['selection', 'completed', 'latestContext'].some((lane) => coverage[lane] === 'gap');
  }

  function publicFields(session) {
    // A shell or native Memda chat session has NO native owner: it publishes no envelope at all, so
    // nothing downstream can mistake an explicit null owner for a native one.
    const agentType = nativeAgentFor(session);
    if (!agentType) return null;
    const owner = canonicalOwnerOf(session);
    // A LIVE never-prompted OpenCode tab is the ONE null-owner case with its own reason; every
    // other null-owner case keeps `owner_unavailable`.
    if (!owner) return S.publicModelFields({ owner: null, health: { status: 'unavailable', reason: nullOwnerHealthReason(session, agentType), owner: null, lastSuccessRevision: null } });
    const entry = observationHealth.get(session) || null;
    const live = entry && psafeGeneration.sameOwner(entry.owner, owner) ? entry : null;
    const health = live
      ? { status: live.status, reason: live.reason, owner, lastSuccessRevision: live.lastSuccessRevision }
      /*
       * A KNOWN owner with no private health record is `owner_unavailable` — the
       * same answer a replacement/new owner gets — never `no_model_evidence`. That reason is reserved
       * for an actual safe read that found nothing (a complete BOF page, an empty hydrate restore, or a
       * first page MAIN refused to acknowledge). Neither case may borrow another owner's receipt.
       */
      : { status: 'unavailable', reason: 'owner_unavailable', owner, lastSuccessRevision: null };
    return S.publicModelFields({ owner, health, switchEvent: session?.[MODEL_SWITCH_EVENT_KEY] || null });
  }

  function publicSignature(session) {
    const fields = publicFields(session);
    if (!fields) return '';
    return S.publicModelSignature(fields, session?.model_state?.revision);
  }

  /*
   * The collector-health handoff. `coding-agent-models` calls this AFTER it has ACTUALLY
   * stored (or refused to store) the page's checkpoint, passing the real stored boolean, the accepted
   * transition descriptor and a private currentness closure. Everything here is classification of a
   * bounded local outcome — no serialization, no result-supplied authority.
   */
  function observeCollectorResult(session, result, outcome, privateOptions = {}) {
    if (!session || typeof session !== 'object') return false;
    const owner = canonicalOwnerOf(session);
    if (!owner) return false;
    // A superseded context is passed a null outcome: it publishes no stale failure at all.
    if (!outcome || typeof outcome !== 'object') return false;
    // A SUPERSEDED outcome is ineligible for EVERY classification below, including the
    // no-evidence fallback -- dropping only `outcome.failure` would still let that fallback publish.
    if (outcome.reason === 'superseded') return false;
    const fence = typeof privateOptions.currentness === 'function' ? privateOptions.currentness : null;
    if (!fenceHolds(fence)) return false;
    if (getSession(owner.ctmSessionId) !== session) return false;
    if (!psafeGeneration.sameOwner(psafeGeneration.snapshot(session, owner.agentType), owner)) return false;

    const existing = healthRecordExists(session, owner);
    const before = healthRecord(session, owner);
    const revision = Number.isSafeInteger(outcome.state?.revision) ? outcome.state.revision : null;
    const processed = Number.isSafeInteger(outcome.processedValidCount) && outcome.processedValidCount > 0 ? outcome.processedValidCount : 0;
    const checkpointOffered = result?.modelScanCheckpoint !== undefined || result?.modelScanInputRevision !== undefined;
    const checkpointStored = privateOptions.checkpointStored === true;
    const transition = privateOptions.transition && typeof privateOptions.transition === 'object' ? privateOptions.transition : null;
    const sourceBinding = typeof privateOptions.sourceBinding === 'string' ? privateOptions.sourceBinding : null;
    // The bounded failure category recorded AT THE ACTUAL BRANCH (never derived from the ambiguous
    // `owner` word, which several unrelated branches share).
    const failure = typeof outcome.failure === 'string' ? outcome.failure : null;

    const keepReceipt = () => (before.lastSuccessRevision === undefined ? null : before.lastSuccessRevision);
    const transientFailure = (reason, blocker) => publishHealth(session, owner, {
      status: 'unavailable', reason, lastSuccessRevision: keepReceipt(),
      blocker: blocker !== undefined ? blocker : before.blocker || null,
      evidence: before.evidence === true, sourceBinding: sourceBinding || before.sourceBinding || null,
    }, fence);

    if (failure === 'provider_read_failed') return transientFailure('provider_read_failed', 'provider_read_failed');
    if (failure === 'queue_full') return transientFailure('queue_full');
    if (failure === 'model_store_unavailable') return transientFailure('model_store_unavailable');
    if (failure === 'invalid_observation' || outcome.invalidObservation === true) return transientFailure('invalid_observation');
    if (failure === 'owner_unavailable') return transientFailure('owner_unavailable');

    /*
     * Only a checkpoint main ACTUALLY stored may establish an acknowledged SCANNER read. A page whose
     * cursor was refused (wrong token, invalid transition, supersession, store refusal) never becomes
     * current — and never downgrades an already-established state either.
     */
    if (checkpointOffered && !checkpointStored) {
      if (existing) return false;
      return publishHealth(session, owner, {
        status: 'unavailable', reason: 'no_model_evidence', lastSuccessRevision: null,
        evidence: false, blocker: null, sourceBinding: sourceBinding || null,
      }, fence);
    }

    // A validated reset (the already-accepted transition descriptor) retires accumulated prior scan
    // evidence: the new bytes are a different scan, so nothing from the old one may be inherited.
    const resetRetires = !!(transition && transition.reset === true)
      || (!!sourceBinding && !!before.sourceBinding && before.sourceBinding !== sourceBinding);
    const next = {
      owner,
      status: 'unavailable', reason: 'no_model_evidence',
      lastSuccessRevision: resetRetires ? null : keepReceipt(),
      evidence: !resetRetires && before.evidence === true,
      blocker: resetRetires ? null : before.blocker || null,
      sourceBinding: sourceBinding || before.sourceBinding || null,
    };
    if (processed > 0) {
      next.evidence = true;
      if (revision !== null) next.lastSuccessRevision = revision;
    }

    if (checkpointOffered) {
      const coverage = result?.modelScanCheckpoint?.coverage || null;
      if (result?.partial === true || coverageIsPartial(coverage)) {
        // An acknowledged PARTIAL page: safe progress, never completion. Usable ACKed evidence stays.
        next.status = 'partial';
        next.reason = 'scan_partial';
        next.blocker = 'scan_partial';
        return publishHealth(session, owner, next, fence);
      }
      // A complete validated scanner read. Only usable same-origin evidence (this page's processed
      // facts or prior ACKed evidence) makes it current; workRemaining:false alone proves nothing.
      if (next.evidence) { next.status = 'current'; next.reason = null; next.blocker = null; }
      else { next.status = 'unavailable'; next.reason = 'no_model_evidence'; next.blocker = null; }
      return publishHealth(session, owner, next, fence);
    }

    // A non-scanner collector (Gemini/OpenCode): typed observations and no cursor at all. Validated
    // usable facts under this captured source/batch may establish current without inventing one.
    if (result?.partial === true) {
      next.status = 'partial'; next.reason = 'scan_partial'; next.blocker = 'scan_partial';
      return publishHealth(session, owner, next, fence);
    }
    if (processed === 0) {
      // An empty legacy result is not a successful read: preserve what is already established, and
      // never freshen.
      if (existing) return false;
      next.status = 'unavailable'; next.reason = 'no_model_evidence';
      return publishHealth(session, owner, next, fence);
    }
    next.status = 'current'; next.reason = null; next.blocker = null;
    return publishHealth(session, owner, next, fence);
  }

  /*
   * A safely processed hook / canonical switch observation may REPAIR a transient store/queue failure
   * (the fact really did commit), but it can never clear an outstanding collector blocker — only a
   * complete validated current-owner collector read may do that.
   */
  function publishSafeProcessedHealth(session, owner, state, fence) {
    const before = healthRecord(session, owner);
    if (before.blocker === 'scan_partial' || before.blocker === 'provider_read_failed') return false;
    const revision = Number.isSafeInteger(state?.revision) ? state.revision : null;
    return publishHealth(session, owner, {
      status: 'current', reason: null,
      lastSuccessRevision: revision !== null ? revision : before.lastSuccessRevision,
    }, fence);
  }

  /*
   * The private restore origin: matching usable stored facts restore a qualified last-observed state;
   * no usable matching facts is an explicit "no evidence". Empty observations never imply current, and
   * hydration never invents a prior successful collector read.
   */
  function publishHydrateHealth(session, owner, state, fence) {
    const before = healthRecord(session, owner);
    /*
     * A restore between a collector failure and a complete read must NOT wash the
     * outstanding collector blocker/evidence. Until a complete validated current-owner collector read
     * arrives, the failure status/reason (and the collected evidence) are preserved verbatim — a
     * hydrate is a qualified historical restore, not a collector receipt.
     */
    if (before.blocker === 'scan_partial' || before.blocker === 'provider_read_failed') return false;
    const hasFacts = stateHasUsableFact(state);
    return publishHealth(session, owner, {
      status: hasFacts ? 'restored' : 'unavailable',
      reason: hasFacts ? 'restored' : 'no_model_evidence',
      /*
       * A restore reports the receipt this owner's PRIVATE record already
       * holds -- never `state.revision`. The durable ledger revision is history, not evidence that a
       * collector read succeeded for this owner, so a fresh hydrate answers `null`.
       */
      lastSuccessRevision: before.lastSuccessRevision,
      /*
       * A restore is NOT an acknowledged collector page, so it never sets the collector `evidence`
       * flag: a later complete zero-fact BOF page must not be able to inherit current from a hydrate.
       */
      evidence: false, blocker: null, sourceBinding: null,
    }, fence);
  }

  /*
   * Captured host-adoption grant. A surviving physical process
   * keeps its OWN generation, which can be numerically LOWER than a historical timestamp-scale
   * value written for this session before the CTM restart; the ordinary numerical fence and the
   * same-generation provider rebind both (correctly) refuse it. Repairing that is a PRIVILEGED
   * operation, so permission is recorded here as a private per-session-object WeakMap entry —
   * never a serializable session flag and never a client-supplied field — and it is written
   * from exactly one place: the captured host-adoption finalization boundary, after the
   * lifecycle attach succeeded and before the session is announced live.
   */
  const adoptedAuthorities = new WeakMap();

  // Consume a captured grant ONLY while the map still holds THAT exact object, so a NEWER
  // replacement grant registered during an old await survives it (same-grant consumption is unchanged).
  function consumeAdoptionGrant(session, capturedGrant) {
    if (!session || typeof session !== 'object' || !capturedGrant) return false;
    if ((adoptedAuthorities.get(session) || null) !== capturedGrant) return false;
    adoptedAuthorities.delete(session);
    return true;
  }

  function qualifiedAdoptionOwner(session, adapter, isCurrentOwner) {
    if (!session || typeof session !== 'object') return null;
    const sessionId = String(session.id || '').trim();
    if (!sessionId) return null;
    // The callback is the caller's live ownership predicate (server.js passes the existing
    // actualOwnerIsCurrent validator) — it must be present AND currently true.
    if (typeof isCurrentOwner !== 'function') return null;
    try { if (isCurrentOwner() !== true) return null; } catch { return null; }
    if (getSession(sessionId) !== session) return null;
    if (!adapter || typeof adapter !== 'object' || session.ptyProcess !== adapter) return null;
    const agentType = S.detectAgentType(session.cmd || '');
    const harness = S.ADOPTION_HARNESSES[agentType];
    if (!harness) return null;
    const generation = adapter.modelProcessGeneration;
    if (!Number.isSafeInteger(generation) || generation <= 0) return null;
    // BOTH receipts must be real, session/generation-bound recipes for THIS harness with an exact
    // non-null provider thread, and must be the SAME sanitized recipe — no argv inference and no
    // "most recently written transcript" guessing, and no authority minted from one side alone.
    const expected = { sessionId, processGeneration: generation };
    const adapterRecipe = S.modelExecutionRecipeMetadata(adapter.modelExecutionRecipe, expected).modelExecutionRecipe;
    if (!psafeGeneration.validAdoptionRecipe(adapterRecipe, harness)) return null;
    const sessionRecipe = S.modelExecutionRecipeMetadata(session._modelExecutionRecipe, expected).modelExecutionRecipe;
    if (!psafeGeneration.validAdoptionRecipe(sessionRecipe, harness) || !psafeGeneration.sameRecipe(sessionRecipe, adapterRecipe)) return null;
    const owner = psafeGeneration.snapshot(session, agentType);
    // The owner snapshot must carry the SAME positive generation and the SAME provider thread
    // the receipt names; a missing/malformed session generation yields no authority (snapshot
    // falls back to _ptySpawnedAt/createdAt, which is a timestamp, never an adoption floor).
    if (!owner || owner.processGeneration !== generation) return null;
    if (owner.providerSessionId !== adapterRecipe.providerThreadId) return null;
    return Object.freeze({
      sessionId, agentType, harness, generation, owner,
      providerThreadId: adapterRecipe.providerThreadId, recipe: adapterRecipe, adapter, isCurrentOwner,
    });
  }

  // Re-validated before EVERY owner request and after EVERY await: a replacement
  // PTY, a changed adapter OR session receipt, a moved adapter generation, a moved owner tuple or
  // a revoked callback invalidates the grant instead of letting a stale adoption publish.
  function adoptionGrantIsCurrent(grant, session, owner) {
    if (!grant) return false;
    if (getSession(grant.sessionId) !== session) return false;
    if (session.ptyProcess !== grant.adapter) return false;
    if (!psafeGeneration.sameOwner(grant.owner, owner)) return false;
    if (!psafeGeneration.sameOwner(psafeGeneration.snapshot(session, grant.agentType), owner)) return false;
    if (session.ptyProcess.modelProcessGeneration !== grant.generation) return false;
    const expected = { sessionId: grant.sessionId, processGeneration: grant.generation };
    const adapterRecipe = S.modelExecutionRecipeMetadata(session.ptyProcess.modelExecutionRecipe, expected).modelExecutionRecipe;
    if (!adapterRecipe || !psafeGeneration.sameRecipe(adapterRecipe, grant.recipe)) return false;
    const sessionRecipe = S.modelExecutionRecipeMetadata(session._modelExecutionRecipe, expected).modelExecutionRecipe;
    if (!sessionRecipe || !psafeGeneration.sameRecipe(sessionRecipe, grant.recipe)) return false;
    try { return grant.isCurrentOwner() === true; } catch { return false; }
  }

  function clearDiagnostics(sessionId) {
    const suffix = `:${sessionId}`;
    for (const key of diagnostics.keys()) if (key.endsWith(suffix)) diagnostics.delete(key);
  }

  function enqueue(owner, session, work) {
    const id = owner.ctmSessionId;
    let queue = queues.get(id);
    if (!queue) { queue = { tail: Promise.resolve(), pending: 0 }; queues.set(id, queue); }
    if (queue.pending >= MAX_PENDING_PER_SESSION) return null;
    queue.pending += 1;
    const result = queue.tail.then(async () => {
      if (!isCurrent(session, owner)) return { changed: false, deferred: true, reason: 'superseded' };
      return work();
    });
    queue.tail = result.catch(() => undefined);
    return result.finally(() => {
      queue.pending -= 1;
      if (queue.pending === 0 && queues.get(id) === queue) queues.delete(id);
    });
  }

  function committedProjection(session, state) {
    const modelFact = S.compatibilityModelFact(state);
    const selection = state.selection;
    const next = {
      model_state: state,
      model_id: modelFact?.value || '',
      model_provider: modelFact?.providerId || (modelFact?.value === session.model_id ? session.model_provider : '') || '',
      model_selected: selection?.value || '',
      model_source: modelFact?.source || selection?.source || '',
      model_observed_at: modelFact?.observedAtMs ?? selection?.observedAtMs ?? 0,
      model_last_turn: state.lastCompletedTurn?.value || '',
      model_effort: modelFact?.effort || '',
    };
    let changed = false;
    for (const [key, value] of Object.entries(next)) {
      if (key === 'model_state' ? JSON.stringify(session[key] || null) !== JSON.stringify(value) : session[key] !== value) {
        session[key] = value;
        changed = true;
      }
    }
    return changed;
  }

  function notifyNativeSelection(session, observation) {
    if (observation.kind !== 'selection' || !S.NATIVE_SELECTION_SOURCES.has(observation.source)) return;
    try {
      const outcome = onNativeSelection(session.id, observation);
      if (outcome && typeof outcome.then === 'function') outcome.catch((error) => diagnostic('native-selection-callback-failed', session.id, psafeGeneration.cleanError(error)));
    } catch (error) { diagnostic('native-selection-callback-failed', session.id, psafeGeneration.cleanError(error)); }
  }

  /*
   * The public local apply. The optional THIRD argument is
   * a PRIVATE liveness FUNCTION (never a serializable field, never read out of `result`/hook/client
   * JSON). It is forwarded through `enqueue` into the locked implementation and checked again when the
   * queued work actually runs, so a source change while waiting issues ZERO bind requests. Legacy
   * callers that omit it behave exactly as before.
   */
  async function applyResult(session, result = {}, isStillCurrent) {
    return runApply(session, result, isStillCurrent, 'legacy');
  }

  /*
   * A bounded failure category is recorded AT THE BRANCH that failed, because several unrelated
   * branches share the ambiguous word `owner`. It is internal metadata only: it is never serialized
   * into a session/worker/client payload.
   */
  function recordFailureHealth(session, owner, reason, fence) {
    if (!owner || !session || typeof session !== 'object') return false;
    const before = healthRecord(session, owner);
    return publishHealth(session, owner, {
      status: 'unavailable',
      reason,
      lastSuccessRevision: before.lastSuccessRevision,
      evidence: before.evidence === true,
      blocker: reason === 'provider_read_failed' ? 'provider_read_failed' : before.blocker || null,
    }, fence);
  }

  async function runApply(session, result = {}, isStillCurrent, origin) {
    const sessionId = String(session?.id || '');
    const firstObservation = Array.isArray(result.observations) ? result.observations[0] : null;
    const agentType = result.owner?.agentType || firstObservation?.agentType || (result.agentType || '');
    const owner = result.owner || psafeGeneration.snapshot(session, agentType);
    /*
     * Two independent rules, both checked BEFORE any classification or
     * health write:
     *   (a) the canonical owner comes from the SESSION alone -- there is no `|| suppliedOwner` fallback,
     *       so a foreign `result.owner` can never become the subject of a health record;
     *   (b) a foreign `result.owner` is rejected WITHOUT any health write at all: an old-source result
     *       must not degrade the CURRENT owner's health, and the public getter already reports
     *       `owner_unavailable` for a known owner that has no private record.
     * The fence (live session object + exact canonical owner + the private predicate) is re-checked
     * immediately before the WeakMap mutation and the broadcast, so a failure classification can never
     * publish for a context whose captured currentness is false.
     */
    const canonical = canonicalOwnerOf(session);
    const healthFence = () => {
      if (!canonical) return false;
      if (!isCurrent(session, canonical)) return false;
      if (typeof isStillCurrent !== 'function') return true;
      try { return isStillCurrent() === true; } catch { return false; }
    };
    const foreignOwner = !!result.owner && (!canonical || !psafeGeneration.sameOwner(result.owner, canonical));
    const writeFailure = (reason) => {
      if (foreignOwner || !canonical) return false;
      if (!fenceHolds(healthFence)) return false;
      return recordFailureHealth(session, canonical, reason, healthFence);
    };
    if (foreignOwner || !owner || result.id !== sessionId || owner.ctmSessionId !== sessionId || !isCurrent(session, owner)) {
      diagnostic('owner-unavailable', sessionId);
      writeFailure('owner_unavailable');
      return { changed: false, deferred: true, reason: 'owner', failure: 'owner_unavailable' };
    }
    if (result.error || (result.reason && result.reason !== 'unknown' && result.partial !== true)) {
      diagnostic('provider-read-failed', sessionId, psafeGeneration.cleanError(result.error));
      writeFailure('provider_read_failed');
      return { changed: false, deferred: true, reason: 'read', failure: 'provider_read_failed' };
    }
    if (result.partial === true) {
      for (const item of (Array.isArray(result.diagnostics) ? result.diagnostics : []).slice(0, 8)) {
        diagnostic(`partial-read-${String(item?.errorCode || item?.source || 'unknown').slice(0, 64)}`, sessionId, psafeGeneration.cleanError(item?.error));
      }
    }
    const queued = enqueue(owner, session, () => applyResultLocked(session, owner, result, isStillCurrent, origin));
    if (!queued) {
      diagnostic('queue-full', sessionId);
      writeFailure('queue_full');
      return { changed: false, deferred: true, reason: 'busy', failure: 'queue_full' };
    }
    return queued;
  }

  /*
   * `isStillCurrent` is a PRIVATE, non-serialized liveness predicate passed
   * only by a native-switch operation on this thread. It is deliberately NOT part of `result`
   * (never a payload field, never persisted, never minted from a hook) and it can only ever REMOVE
   * authority — it never grants adoption. Ordinary polling passes nothing, so its behavior is
   * byte-identical to before.
   */
  function fenceBreach(isStillCurrent, sessionId, stage) {
    if (typeof isStillCurrent !== 'function') return false;
    let ok = false;
    try { ok = isStillCurrent() === true; } catch { ok = false; }
    if (ok) return false;
    diagnostic('switch-superseded', sessionId, stage);
    return true;
  }

  async function applyResultLocked(session, owner, result, isStillCurrent, origin) {
    const sessionId = owner.ctmSessionId;
    let finalState = null;
    let committed = false;
    let deferredReason = result.partial === true ? 'partial' : '';
    const committedSelections = [];
    /*
     * Bounded LOCAL processing evidence. Count only observations the durable owner actually
     * processed for THIS owner: a changed write, a valid stale replay and a validated no-op. A refusal
     * (invalid/malformed/foreign) never counts, and `changed:false` alone is not evidence. Never
     * serialized onto a session or worker payload.
     */
    let processedValidCount = 0;
    let invalidObservation = false;
    // The bounded failure category recorded AT the branch that failed (never derived from the
    // ambiguous `owner` word several branches share). Internal only.
    let failure = null;
    /*
     * The privileged grant this apply is running under is captured ONCE here,
     * BEFORE any await, and every failure publication re-proves THAT captured object.
     *
     * The previous form re-read the mutable `adoptedAuthorities` WeakMap at publication time, which
     * broke the captured-proof contract in two ways: the terminal adopt catch consumes the entry before
     * it publishes (so a revoked grant vanished and the old await sailed through), and a REPLACEMENT
     * grant registered later could stand in for the original. Nothing is re-captured or re-minted — only
     * the object captured at entry (or the local proof retained after a successful adoption) is used.
     */
    const entryGrant = adoptedAuthorities.get(session) || null;
    let proof = null;
    const failureFence = () => {
      if (typeof isStillCurrent === 'function') {
        let predicateOk = false;
        try { predicateOk = isStillCurrent() === true; } catch { predicateOk = false; }
        if (!predicateOk) return false;
      }
      const captured = proof || entryGrant;
      return !captured || adoptionGrantIsCurrent(captured, session, owner);
    };
    // A failure may only be REPORTED while the captured privileged proof AND the live owner
    // still hold; otherwise the ENTIRE outcome is superseded (no state, progress or failure claim).
    const failureEligible = () => isCurrent(session, owner) && fenceHolds(failureFence);
    const failureOutcome = (category, publicReason) => {
      if (!failureEligible()) return { changed: false, deferred: true, reason: 'superseded' };
      recordFailureHealth(session, owner, category, failureFence);
      return { changed: false, deferred: true, reason: publicReason, failure: category };
    };
    /*
     * `scanProgressAccepted` is the ONLY thing that authorizes main to advance a
     * native-scan cursor, so it is computed from the whole apply, not from the request. An invalid or
     * unbound checkpoint, an observation this owner refused, a supersession, a fence breach, a read or
     * write failure and a queue-full refusal all leave it false, and a stale/no-op fact that was
     * VALIDATED still counts as successfully processed. A partial page may acknowledge safe progress,
     * which is exactly why acceptance is computed here and not from `deferred`.
     */
    const scanOffered = result.modelScanCheckpoint !== undefined || result.modelScanInputRevision !== undefined;
    // The request token is a null-or-positive-safe-INTEGER. No string coercion: "1" is a different
    // value from 1, and a result that carries the wrong one describes a different request.
    const inputRevision = result.modelScanInputRevision;
    const inputRevisionValid = inputRevision === null
      || (Number.isSafeInteger(inputRevision) && inputRevision > 0);
    // An OFFERED scan without a checkpoint that survives the closed-schema validator is never accepted.
    const validatedCheckpoint = scanOffered && result.modelScanCheckpoint !== undefined
      ? S.normalizeModelScanCheckpoint(result.modelScanCheckpoint, owner) : null;
    const scanAcceptable = inputRevisionValid && validatedCheckpoint !== null
      && (inputRevision === null || validatedCheckpoint.revision > inputRevision);
    let scanAborted = false;
    const scanOutcome = (accepted) => (scanOffered ? {
      scanProgressAccepted: accepted === true && scanAcceptable,
      // Pending is read from the VALIDATED checkpoint's own coverage, never from the raw result field.
      scanPending: accepted === true && scanAcceptable && validatedCheckpoint.coverage.workRemaining === true,
    } : {});
    /*
     * A captured host-adoption grant is validated
     * BEFORE any owner request — an invalid context refuses outright rather than falling through to
     * the ordinary bind/persist/broadcast. Once consumed (exact adopt, or already-current) the
     * SAME captured proof is retained in `proof` and re-checked before every later await and
     * before publishing, so a replaced adapter can never late-broadcast. Normal polling has no
     * WeakMap entry and can never mint authority from its own result or a client payload.
     */
    const grant = entryGrant;
    if (grant && !adoptionGrantIsCurrent(grant, session, owner)) {
      consumeAdoptionGrant(session, grant);
      diagnostic('adoption-authority-invalid', sessionId, 'before-bind');
      return { changed: false, deferred: true, reason: 'superseded' };
    }
    let bound;
    // Before the FIRST owner request. A replacement that landed while the switch
    // evidence was being persisted must issue zero bind requests.
    if (fenceBreach(isStillCurrent, sessionId, 'locked-before-bind')) return { changed: false, deferred: true, reason: 'superseded' };
    try { bound = await sendOwnerRequest('bindCodingSessionModelState', { owner }); }
    catch (error) {
      diagnostic('owner-unavailable', sessionId, psafeGeneration.cleanError(error));
      return failureOutcome('model_store_unavailable', 'owner');
    }
    if (!isCurrent(session, owner)) return { changed: false, deferred: true, reason: 'superseded' };
    if (fenceBreach(isStillCurrent, sessionId, 'locked-after-bind')) return { changed: false, deferred: true, reason: 'superseded' };
    if (grant && !adoptionGrantIsCurrent(grant, session, owner)) {
      consumeAdoptionGrant(session, grant);
      diagnostic('adoption-authority-invalid', sessionId, 'after-bind');
      return { changed: false, deferred: true, reason: 'superseded' };
    }
    if (grant) {
      if (!bound?.reason && bound?.state && psafeGeneration.sameOwner(bound.state, owner)) {
        // Already bound to the exact current owner: the grant is spent — consume it without a
        // needless adoption write (which would only churn the revision).
        consumeAdoptionGrant(session, grant);
        proof = grant;
      } else if (bound?.reason === 'stale' || bound?.reason === 'owner') {
        const previousOwner = psafeGeneration.ownerTuple(bound.state);
        const previousRevision = Number.isSafeInteger(bound.revision) ? bound.revision : null;
        /*
         * A prior tuple WITHOUT a top-level revision is
         * not a CAS. The store's ownerRow-absent branch answers `owner` with the historical state
         * but no top-level revision, and a session with no model state at all answers with none
         * either — writing adopt({previousOwner:null,expectedRevision:null}) for those would be an
         * INVALID operation (adopt itself refuses when there is no current state, so the write
         * could only ever churn or lie). Defer instead, RETAINING the qualified proof: the
         * existing scheduler re-asks on a later tick, by which time the target mapping exists and
         * bind answers `stale` with the exact revision this CAS needs. Never consume, never guess.
         */
        if (!previousOwner || previousRevision === null) {
          if (adoptionGrantIsCurrent(grant, session, owner)) {
            diagnostic('adoption-deferred', sessionId, 'prior-cas-incomplete');
            return { changed: false, deferred: true, reason: String(bound.reason || 'owner') };
          }
          consumeAdoptionGrant(session, proof || grant);
          diagnostic('adoption-authority-invalid', sessionId, 'prior-cas-incomplete');
          return { changed: false, deferred: true, reason: 'superseded' };
        }
        let adopted;
        if (fenceBreach(isStillCurrent, sessionId, 'locked-before-adopt')) return { changed: false, deferred: true, reason: 'superseded' };
        try {
          // Exact prior tuple + exact revision CAS: the store performs no write on a mismatch, and
          // this is the ONLY caller that may move an owner DOWN to a surviving process.
          adopted = await sendOwnerRequest('adoptCodingSessionModelOwner', {
            owner, options: { previousOwner, expectedRevision: previousRevision },
          });
        } catch (error) {
          /*
           * A THROWN terminal generation-invalid is the same terminal
           * rule as the returned `invalid` refusal — the store's transaction already rolled back and
           * no later tick can make this row advance, so the privileged attempt is consumed and the
           * caller is told `invalid` instead of a retryable owner-availability blip.
           */
          if (String(error?.code || '') === TERMINAL_GENERATION_INVALID_CODE) {
            consumeAdoptionGrant(session, proof || grant);
            diagnostic('adoption-refused', sessionId, psafeGeneration.cleanError(error));
            // A structural adoption-generation failure is a STORE failure, published for the
            // current owner only while the captured proof still holds.
            return failureOutcome('model_store_unavailable', 'invalid');
          }
          // Any other thrown error is owner/transport unavailability: the grant survives ONLY while
          // the captured proof is still valid, so the existing scheduler may retry it later;
          // otherwise it is void and nothing publishes.
          if (adoptionGrantIsCurrent(grant, session, owner)) {
            diagnostic('owner-unavailable', sessionId, psafeGeneration.cleanError(error));
            return failureOutcome('model_store_unavailable', 'owner');
          }
          consumeAdoptionGrant(session, proof || grant);
          diagnostic('adoption-authority-invalid', sessionId, 'owner-error');
          return { changed: false, deferred: true, reason: 'superseded' };
        }
        if (adopted?.changed !== true || !adopted.state) {
          /*
           * A refusal is RETRYABLE only while the store is provably
           * untouched AND the full captured proof is still valid. The real case is a temporarily
           * missing target agent_sessions row: bind answers `stale` with the historical
           * tuple/revision, adopt then answers `owner` with EXACTLY the same prior tuple/revision
           * because ownerRow() is absent — nothing changed, so the grant stays and the existing
           * scheduler repairs it on a later tick. ANY other refusal — a different tuple/revision,
           * a prior state that vanished between the bind and the CAS, or a TERMINAL reason such as
           * `invalid` (revision overflow: the store can never advance this row) — is terminal:
           * consume, and never retarget or fall through to another bind (that would be a write
           * against an unrelated owner). Only the transient `owner` refusal with an unchanged prior
           * tuple/revision keeps the privileged attempt alive.
           */
          const transientOwnerRefusal = String(adopted?.reason || '') === 'owner';
          const storeUntouched = transientOwnerRefusal && !!adopted?.state
            && psafeGeneration.sameOwner(adopted.state, previousOwner) && adopted.revision === previousRevision;
          if (storeUntouched && adoptionGrantIsCurrent(grant, session, owner)) {
            diagnostic('adoption-deferred', sessionId, String(adopted?.reason || 'not-changed'));
            return { changed: false, deferred: true, reason: String(adopted?.reason || 'owner') };
          }
          consumeAdoptionGrant(session, proof || grant);
          diagnostic('adoption-refused', sessionId, String(adopted?.reason || 'not-changed'));
          // A terminal refusal is a bounded STORE failure for the current owner: it may never project
          // an adoption, and it never retries the privileged attempt.
          return failureOutcome('model_store_unavailable', String(adopted?.reason || 'owner'));
        }
        if (!isCurrent(session, owner) || !adoptionGrantIsCurrent(grant, session, owner)) {
          consumeAdoptionGrant(session, proof || grant);
          diagnostic('adoption-authority-invalid', sessionId, 'after-adopt');
          return { changed: false, deferred: true, reason: 'superseded' };
        }
        if (fenceBreach(isStillCurrent, sessionId, 'locked-after-adopt')) return { changed: false, deferred: true, reason: 'superseded' };
        consumeAdoptionGrant(session, proof || grant);
        // The local captured PROOF outlives the map entry: the rest of this apply keeps proving
        // the same adapter/recipe/owner before persisting and before publishing.
        proof = grant;
        bound = adopted;
      } else if (bound?.reason) {
        /*
         * A bind refusal that is neither `stale` nor `owner` is not a
         * transient mapping gap — `invalid` means the store can never advance this row (revision
         * overflow), so the privileged attempt is spent rather than retried on every later tick.
         * Consuming here never falls through to another bind: the ordinary return below still
         * reports the refusal.
         */
        consumeAdoptionGrant(session, proof || grant);
        diagnostic('adoption-refused', sessionId, String(bound.reason));
      }
    }
    if (bound?.reason === 'owner' && bound.state && bound.state.ctmSessionId === owner.ctmSessionId && bound.state.agentType === owner.agentType && bound.state.processGeneration === owner.processGeneration && bound.state.providerSessionId !== owner.providerSessionId && Number.isSafeInteger(bound.revision)) {
      const previousOwner = { ctmSessionId: bound.state.ctmSessionId, agentType: bound.state.agentType, providerSessionId: bound.state.providerSessionId, processGeneration: bound.state.processGeneration };
      if (!isCurrent(session, owner)) return { changed: false, deferred: true, reason: 'superseded' };
      if (fenceBreach(isStillCurrent, sessionId, 'locked-before-rebind')) return { changed: false, deferred: true, reason: 'superseded' };
      try { bound = await sendOwnerRequest('bindCodingSessionModelState', { owner, options: { previousOwner, expectedRevision: bound.revision } }); }
      catch (error) {
        diagnostic('owner-unavailable', sessionId, psafeGeneration.cleanError(error));
        return failureOutcome('model_store_unavailable', 'owner');
      }
      if (!isCurrent(session, owner)) return { changed: false, deferred: true, reason: 'superseded' };
      if (fenceBreach(isStillCurrent, sessionId, 'locked-after-rebind')) return { changed: false, deferred: true, reason: 'superseded' };
    }
    if (!bound?.state || bound.reason) {
      diagnostic(bound?.reason || 'owner-unavailable', sessionId);
      return failureOutcome('model_store_unavailable', bound?.reason || 'owner');
    }
    /*
     * The BOUND state itself must validate before it is projected, counted or
     * acknowledged. An owner-shaped but malformed reply (the right four fields with a non-integer
     * revision, or a fact grammar the reducer would never produce) fails closed here.
     */
    if (!storeReplyUsable(bound.state, owner)) {
      diagnostic('owner-unavailable', sessionId, 'malformed-bound-state');
      return failureOutcome('model_store_unavailable', 'owner');
    }
    finalState = bound.state;
    committed = bound.changed === true;
    let revision = Number.isSafeInteger(bound.revision) ? bound.revision : finalState.revision;
    for (const observation of Array.isArray(result.observations) ? result.observations : []) {
      if (observation?.kind === 'failed-turn') continue; // refused-turn evidence for the lead-model observer only, never model state
      if (!psafeGeneration.sameOwner(observation, owner)) { deferredReason = 'owner'; scanAborted = true; break; }
      if (!isCurrent(session, owner)) { deferredReason = 'superseded'; scanAborted = true; break; }
      // Revalidate the captured switch lifetime immediately before EVERY owner
      // mutation request, not only after the last await.
      if (fenceBreach(isStillCurrent, sessionId, 'locked-before-persist')) return { changed: false, deferred: true, reason: 'superseded' };
      // An adopted apply keeps proving the SAME captured adapter/recipe/owner
      // before every persistence await — a replacement must not write observations.
      if (proof && !adoptionGrantIsCurrent(proof, session, owner)) {
        consumeAdoptionGrant(session, proof);
        diagnostic('adoption-authority-invalid', sessionId, 'replaced-during-persist');
        return { changed: false, deferred: true, reason: 'superseded' };
      }
      let persisted;
      try { persisted = await sendOwnerRequest('persistCodingSessionModelObservation', { expectedRevision: revision, observation }); }
      catch (error) {
        diagnostic('owner-unavailable', sessionId, psafeGeneration.cleanError(error));
        failure = failure || 'model_store_unavailable';
        deferredReason = 'owner';
        scanAborted = true;
        break;
      }
      /*
       * Check the fence IMMEDIATELY after the persist await and BEFORE recording the
       * commit. A replacement landing during persistence may leave the old owner's durable evidence
       * already committed (that write is not rolled back), but it must not mark this observation
       * committed, must not push a committed selection, and must not reach the projection below.
       */
      if (fenceBreach(isStillCurrent, sessionId, 'locked-after-persist')) return { changed: false, deferred: true, reason: 'superseded' };
      if (persisted?.reason === 'stale' && persisted.revision === revision && storeReplyUsable(persisted.state, owner)) {
        /*
         * A VALID but EMPTY state is not processed evidence. A stale replay
         * counts, and the page may acknowledge, ONLY when the reply state actually carries a usable
         * fact; otherwise the page is a bounded store failure (no count, no ACK, no projection).
         */
        if (!stateHasUsableFact(persisted.state)) {
          failure = failure || 'model_store_unavailable';
          deferredReason = deferredReason || 'owner';
          diagnostic('owner-unavailable', sessionId, 'stale-without-usable-fact');
          scanAborted = true;
          continue;
        }
        diagnostic('stale-observation', sessionId);
        finalState = persisted.state;
        processedValidCount += 1;
        continue;
      }
      /*
       * The refusal branch only owns a state the EXISTING validator accepts for THIS owner; an
       * owner-shaped malformed refusal reply falls through to the malformed gate below instead of being
       * assigned as the projection.
       */
      if (persisted?.reason === 'invalid' && persisted.revision === revision && storeReplyUsable(persisted.state, owner)) {
        diagnostic('invalid-observation', sessionId);
        finalState = persisted.state;
        // The refusal stays DISTINGUISHABLE even when the page keeps processing other facts.
        invalidObservation = true;
        failure = failure || 'invalid_observation';
        /*
         * An observation the durable reducer REJECTED AS INVALID is not a safely processed fact, so
         * the page that contained it may not acknowledge scan progress -- not even when other facts in the
         * same page were valid, or were durably committed before this one. (A `stale` rejection is the
         * legitimate no-op path and keeps acknowledging: it means the fact was already superseded, not that
         * it was malformed.) The narrower scope keeps legacy non-scanner callers on their previous
         * handling: only a page that arrived as a SCANNER page marks itself failed here.
         */
        if (result.modelScanCheckpoint !== undefined || result.modelScanInputRevision !== undefined) scanAborted = true;
        continue;
      }
      /*
       * A reply whose state does not VALIDATE (or belongs to another owner) is not a fact this owner
       * processed: it may not replace the projected state, feed the usable count, or acknowledge scan
       * progress. Valid stale/no-op semantics stay untouched -- those are handled on a state the
       * existing validator accepts (the stale branch above, the no-op branch below).
       */
      if (persisted?.state && !storeReplyUsable(persisted.state, owner)) {
        failure = failure || 'model_store_unavailable';
        deferredReason = deferredReason || 'owner';
        diagnostic('owner-unavailable', sessionId, 'malformed-store-reply');
        scanAborted = true;
        continue;
      }
      if (persisted?.state && persisted.changed === true) {
        /*
         * A successful PERSIST reply for an offered fact must carry a usable fact. A valid but EMPTY
         * state (a `changed:true` reply with nothing in any slot) is NOT proof this owner processed the
         * page: it is projected nowhere, counted nowhere, and never acknowledged. The legitimate EMPTY
         * state is the first BIND reply, which is handled before this loop.
         */
        if (!stateHasUsableFact(persisted.state)) {
          failure = failure || 'model_store_unavailable';
          deferredReason = deferredReason || 'owner';
          diagnostic('owner-unavailable', sessionId, 'changed-without-usable-fact');
          scanAborted = true;
          continue;
        }
        finalState = persisted.state;
        revision = Number.isSafeInteger(persisted.revision) ? persisted.revision : finalState.revision;
        processedValidCount += 1;
        committed = true;
        launchModelPin.observeServed(owner, observation); leadLaunchRecord.reconcileTurn(session, owner, observation); // Pin + launch record: report-only, never throw
        if (observation.kind === 'selection') committedSelections.push(observation);
      }
      /*
       * A VALIDATED no-op (the owner accepted the fact, it changed no durable value and carried
       * no refusal reason) counts ONLY when the resulting state validates AND holds a usable model
       * fact. An owner-shaped `changed:false` stub with no usable fact is not evidence, and it may not
       * become the projection either.
       */
      if (persisted?.state && persisted.changed !== true && !persisted.reason) {
        if (stateHasUsableFact(persisted.state)) {
          finalState = persisted.state;
          revision = Number.isSafeInteger(persisted.revision) ? persisted.revision : finalState.revision;
          processedValidCount += 1;
        } else {
          // The bounded failure category is recorded AT THIS BRANCH. Without
          // it the page fell through to the "no evidence" classification instead of naming the store
          // refusal, so a valid-but-empty reply for an offered fact read as `no_model_evidence`.
          failure = failure || 'model_store_unavailable';
          deferredReason = deferredReason || 'owner';
          diagnostic('owner-unavailable', sessionId, 'no-usable-fact');
          scanAborted = true;
          continue;
        }
      }
      if (persisted?.reason) {
        deferredReason = persisted.reason;
        failure = failure || 'model_store_unavailable';
        diagnostic(persisted.reason, sessionId);
        scanAborted = true;
        break;
      }
      if (!persisted?.state) {
        deferredReason = 'owner';
        failure = failure || 'model_store_unavailable';
        diagnostic('owner-unavailable', sessionId);
        scanAborted = true;
        break;
      }
    }
    if (!finalState || !isCurrent(session, owner)) return { changed: false, deferred: true, reason: 'superseded' };
    // …and once more before the final publish, so a replacement that landed during the last
    // persistence await can never late-broadcast even when the owner tuple is unchanged.
    if (proof && !adoptionGrantIsCurrent(proof, session, owner)) {
      consumeAdoptionGrant(session, proof);
      diagnostic('adoption-authority-invalid', sessionId, 'replaced-before-publish');
      return { changed: false, deferred: true, reason: 'superseded' };
    }
    // The LAST fence, immediately before the commit projection, the broadcast and
    // the native-selection notification — combined with (never replacing) the ordinary owner check
    // and the privileged adoption proof above.
    if (fenceBreach(isStillCurrent, sessionId, 'locked-before-publish')) return { changed: false, deferred: true, reason: 'superseded' };
    const projected = committedProjection(session, finalState);
    if (projected) {
      try { broadcast(session); }
      catch (error) { diagnostic('broadcast-failed', sessionId, psafeGeneration.cleanError(error)); }
    }
    for (const observation of committedSelections) notifyNativeSelection(session, observation);
    /*
     * A scanner page whose VALIDATED checkpoint still reports runnable
     * work is a PARTIAL page. It may acknowledge safe progress, but it must never be treated as complete --
     * no completion cache, no completion projection -- even when it carried zero model facts.
     */
    if (scanOffered && validatedCheckpoint && validatedCheckpoint.coverage && validatedCheckpoint.coverage.workRemaining === true) {
      deferredReason = deferredReason || 'partial';
    }
    /*
     * The locked success publication. A SCANNER page publishes NO collector health here -- main
     * has not stored its checkpoint yet, and only the applier's post-store observeCollectorResult may
     * claim an acknowledged read. The private origins publish their own semantics:
     *   hydrate      -> restored / no_model_evidence
     *   hook, switch -> may repair a transient store/queue failure, never a collector blocker
     *   legacy       -> a bare direct apply is NOT a successful collector read: no health claim
     */
    if (!failure) {
      const successGuard = () => {
        if (!isCurrent(session, owner)) return false;
        if (typeof isStillCurrent !== 'function') return true;
        try { return isStillCurrent() === true; } catch { return false; }
      };
      if (origin === 'hydrate') publishHydrateHealth(session, owner, finalState, successGuard);
      else if (origin === 'hook' || origin === 'switch') publishSafeProcessedHealth(session, owner, finalState, successGuard);
    } else if (!failureEligible()) {
      // The captured proof no longer holds -> the ENTIRE outcome is superseded.
      return { changed: false, deferred: true, reason: 'superseded' };
    } else {
      // An ACTUAL hook/switch/direct origin has no later collector callback, so the bounded
      // failure publishes HERE under the same guards (receipt + blocker preserved); on the collector path
      // the later observeCollectorResult publishes the same semantic state, which dedups rather than churns.
      recordFailureHealth(session, owner, failure, failureFence);
    }
    if (!deferredReason) clearDiagnostics(sessionId);
    return { changed: committed || projected, deferred: !!deferredReason, ...(deferredReason ? { reason: deferredReason } : {}), state: finalState,
      ...scanOutcome(!scanAborted),
      // Bounded LOCAL processing evidence + the bounded failure category. Internal only: never
      // serialized onto a session/worker/client payload.
      processedValidCount, invalidObservation, failure };
  }

  async function hydrate(session) {
    const actualAgent = S.detectAgentType(session?.cmd || '');
    const owner = actualAgent ? psafeGeneration.snapshot(session, actualAgent) : null;
    if (!owner) {
      diagnostic('owner-unavailable', session?.id);
      recordFailureHealth(session, canonicalOwnerOf(session), 'owner_unavailable');
      return { changed: false, deferred: true, reason: 'owner', failure: 'owner_unavailable' };
    }
    return runApply(session, { id: owner.ctmSessionId, owner, observations: [] }, undefined, 'hydrate');
  }

  /*
   *
   * The captured physical lifetime this switch observation belongs to. Rechecked after EVERY await
   * that precedes a model-owner request or a current projection, so a replacement landing during
   * telemetry persistence leaves truthful historical evidence but issues zero bind/persist
   * requests and zero replacement broadcasts.
   */
  function capturedSwitchLifetime(session) {
    return {
      session,
      adapter: session?.ptyProcess || null,
      generation: psafeGeneration.safeGeneration(session),
      cmd: String(session?.cmd || ''),
    };
  }

  function switchLifetimeIsCurrent(lifetime, session, owner) {
    if (!lifetime || lifetime.session !== session) return false;
    if (getSession(owner.ctmSessionId) !== session) return false;
    if ((session.ptyProcess || null) !== lifetime.adapter) return false;
    if (psafeGeneration.safeGeneration(session) !== lifetime.generation) return false;
    if (String(session.cmd || '') !== lifetime.cmd) return false;
    return psafeGeneration.sameOwner(psafeGeneration.snapshot(session, owner.agentType), owner);
  }

  // The adapter input is rebuilt from the CANONICAL event, never from the replay candidate, so a
  // replayed receipt decodes exactly the evidence it originally retained.
  function switchEventObservations(owner, canonical) {
    return S.claudeHookModelObservations(owner, {
      session_id: canonical.owner.providerSessionId,
      hook_event_name: canonical.hook,
      requested_model: canonical.requestedModel,
      to_model: canonical.toModel,
      timestamp: canonical.receivedAtMs,
    }, canonical.receivedAtMs);
  }

  /*
   * The result revision whose owner fact carries this receipt's canonical row-id cursor.
   * The association also requires the FACT to be PostModelSwitch evidence — a
   * transcript uuid, a db:restore revision or any other source whose revision string happens to
   * equal the row id is not this receipt's decoded result.
   */
  function switchRevisionFor(state, rowId) {
    if (!state || !Number.isSafeInteger(state.revision)) return null;
    for (const key of ['selection', 'resolved']) {
      const fact = state[key];
      if (fact && fact.sourceRevision === rowId && fact.source === POST_MODEL_SWITCH_SOURCE) return state.revision;
    }
    return null;
  }

  // The headline switch evidence for this session, ordered by the canonical durable row id — the
  // same numeric cursor the hook observations use — never by wall-clock receipt time, so a server
  // clock adjustment cannot make the headline disagree with the reducer.
  function projectSwitchEvent(session, owner, canonical) {
    const rowId = Number.isSafeInteger(canonical?.id) ? canonical.id : null;
    if (rowId === null || rowId <= 0) return false;
    if (!isCurrent(session, owner)) return false;
    const current = session[MODEL_SWITCH_EVENT_KEY];
    const currentId = Number.isSafeInteger(current?.id) ? current.id : null;
    if (currentId !== null && rowId <= currentId) return false;
    Object.defineProperty(session, MODEL_SWITCH_EVENT_KEY, {
      value: canonical, enumerable: false, writable: true, configurable: true,
    });
    return true;
  }

  // A payload with no trusted server receipt keeps the EXISTING model behavior and says out loud
  // that the audit record is unavailable. Never invent a receipt, never mint one from a field.
  function applyUnauditedHookObservations(session, owner, payload) {
    const observations = S.claudeHookModelObservations(owner, payload, now());
    if (!observations.length) return { changed: false, deferred: false };
    return runApply(session, { id: owner.ctmSessionId, owner, observations }, undefined, 'hook');
  }

  /*
   * The accepted native-switch operation, on the EXISTING per-session queue (never a second
   * queue): persist the receipt, decode/apply the observations through applyResultLocked, then
   * project the canonical event. The event is built — and therefore validated — BEFORE enqueueing,
   * so a malformed payload never occupies the queue and this function never recursively calls
   * applyResult from inside its own queue.
   */
  async function recordSwitchEvent(session, owner, payload) {
    const sessionId = owner.ctmSessionId;
    const receipt = S.getModelSwitchReceipt(payload);
    if (!receipt) {
      diagnostic('switch-audit-unavailable', sessionId, 'no-trusted-receipt');
      return applyUnauditedHookObservations(session, owner, payload);
    }
    let event;
    try {
      event = S.buildModelSwitchEvent(owner, payload, receipt);
    } catch (error) {
      /*
       * A TRUSTED payload whose switch fields are malformed is a typed invalid
       * refusal. It must NOT fall back to applying the rejected fields as if they were legitimate
       * evidence; only a genuinely MISSING receipt keeps the old unaudited observation behavior.
       */
      diagnostic('switch-event-invalid', sessionId, psafeGeneration.cleanError(error));
      return { changed: false, deferred: true, reason: 'invalid' };
    }
    const lifetime = capturedSwitchLifetime(session);
    const switchStillCurrent = () => switchLifetimeIsCurrent(lifetime, session, owner);
    const queued = enqueue(owner, session, async () => {
      if (!switchStillCurrent()) {
        diagnostic('switch-superseded', sessionId, 'before-audit');
        return { changed: false, deferred: true, reason: 'superseded' };
      }
      let canonical;
      try { canonical = await writeSwitchEvent(event); }
      catch (error) {
        // An explicit deferred audit failure: no claim that the evidence was persisted, and no
        // timer or retry loop is created to try again.
        diagnostic('switch-audit-failed', sessionId, psafeGeneration.cleanError(error));
        return { changed: false, deferred: true, reason: 'audit' };
      }
      /*
       * The writer's reply is a claim, not a fact. Validate the flattened canonical
       * receipt — positive safe row id, canonical event whitelist/owner (including the route keys)
       * and semantic agreement with the event we accepted — before decoding or projecting anything.
       * A malformed or foreign receipt is an explicit deferred audit failure: no bind, no persist,
       * no projection.
       */
      const receiptRow = S.readCanonicalSwitchReceipt(canonical, event);
      if (!receiptRow) {
        diagnostic('switch-audit-failed', sessionId, 'canonical-invalid');
        return { changed: false, deferred: true, reason: 'audit' };
      }
      canonical = receiptRow;
      /*
       * Revalidate IMMEDIATELY after the initial persistence await and BEFORE
       * calling applyResultLocked — that function performs its initial bind BEFORE its own
       * post-await fence, so a replacement landing during telemetry persistence would otherwise
       * reach the store. Zero bind/persist requests, zero replacement broadcasts.
       */
      if (!switchStillCurrent()) {
        diagnostic('switch-superseded', sessionId, 'after-audit');
        return { changed: false, deferred: true, reason: 'superseded' };
      }
      const rowId = String(canonical.id);
      // The canonical row-id cursor is the observation's source revision, so the reducer's
      // existing numeric-cursor ordering (coding-session-model-state.js) makes an older receipt
      // replay stale even at an equal or higher receipt timestamp.
      const observations = switchEventObservations(owner, canonical)
        .map((observation) => ({ ...observation, sourceRevision: rowId }));
      let applied = { changed: false, deferred: false, state: null };
      if (observations.length) {
        // The captured switch lifetime is passed as a PRIVATE predicate into
        // applyResultLocked, which re-checks it before the bind, before and after every owner
        // mutation request, and immediately before its commit projection/broadcast/notify.
        applied = await applyResultLocked(session, owner, { id: sessionId, owner, observations }, switchStillCurrent, 'switch');
      }
      if (!switchStillCurrent()) {
        diagnostic('switch-superseded', sessionId, 'after-apply');
        return { changed: false, deferred: true, reason: 'superseded' };
      }
      // The typed /model becomes this session's PIN. ONE call, here,
      // after the fences above; the write is ADDITIONAL to an accepted switch, so a failure changes
      // nothing else — it is REPORTED and nothing more.
      try { await launchModelPin.record(owner, event, canonical); }
      catch (error) { diagnostic('launch-pin-write-failed', sessionId, psafeGeneration.cleanError(error)); }
      // Fill a STILL-NULL observationRevision with the revision the canonical cursor produced.
      // A separate telemetry write, not cross-domain atomicity: a failure leaves null plus a
      // diagnostic, and a replay preserves the first non-null association. Committed model
      // observations are never rolled back by it.
      if (canonical.observationRevision == null && applied?.state) {
        const matchedRevision = switchRevisionFor(applied.state, rowId);
        if (matchedRevision !== null) {
          try {
            const filled = await writeSwitchEvent({ ...event, observationRevision: matchedRevision });
            const filledRow = S.readCanonicalSwitchReceipt(filled, event);
            /*
             * A malformed association reply is never silent: an absent/foreign row means the
             * association was NOT accepted, so the ORIGINAL canonical receipt (and its null
             * association) is preserved, the already-committed model facts are left alone, and a
             * bounded diagnostic says why.
             */
            if (filledRow && filledRow.id === canonical.id) {
              canonical = filledRow;
            } else {
              diagnostic('switch-revision-failed', sessionId, 'canonical-invalid');
            }
          } catch (error) {
            diagnostic('switch-revision-failed', sessionId, psafeGeneration.cleanError(error));
          }
        }
      }
      if (!switchStillCurrent()) {
        diagnostic('switch-superseded', sessionId, 'before-projection');
        return { changed: false, deferred: true, reason: 'superseded' };
      }
      /*
       * An ACCEPTED current-owner switch event is a semantic payload change even when the ledger
       * did not move (a re-delivery can decode to facts the store already holds), so exactly one
       * publication happens here. An equal replay projects nothing (`projectSwitchEvent` is false for a
       * row id at or below the retained cursor) and is therefore silent.
       */
      if (projectSwitchEvent(session, owner, canonical)) {
        try { broadcast(session); } catch (error) { diagnostic('broadcast-failed', sessionId, psafeGeneration.cleanError(error)); }
      }
      return {
        changed: applied?.changed === true,
        deferred: applied?.deferred === true,
        ...(applied?.deferred ? { reason: applied.reason } : {}),
        state: applied?.state || null,
        event: canonical,
      };
    });
    if (!queued) {
      diagnostic('queue-full', sessionId);
      return { changed: false, deferred: true, reason: 'busy' };
    }
    return queued;
  }

  async function observeHook(id, agentType, route, payload = {}) {
    const sessionId = String(id || '');
    const session = getSession(sessionId);
    const owner = psafeGeneration.snapshot(session, agentType);
    if (!session || !owner || (payload.ctm_id && payload.ctm_id !== owner.ctmSessionId) ||
        payload.agent_id || payload.parent_session_id || payload.child_session_id ||
        (payload.session_id && payload.session_id !== owner.providerSessionId)) {
      diagnostic('hook-owner-rejected', sessionId);
      return { changed: false, deferred: true, reason: 'owner' };
    }
    if (payload.process_generation != null) {
      const supplied = psafeGeneration.safeGenerationValue(payload.process_generation);
      if (supplied === null || supplied !== owner.processGeneration) {
        diagnostic('hook-generation-rejected', sessionId);
        return { changed: false, deferred: true, reason: 'generation' };
      }
    }
    if (agentType === 'gemini') {
      let transcriptPath = payload.transcript_path;
      if (!transcriptPath && payload.payload) {
        try { transcriptPath = JSON.parse(String(payload.payload)).transcript_path; } catch { /* expected: old hook payload may not be JSON */ }
      }
      if (transcriptPath) session._geminiTranscriptPath = String(transcriptPath).slice(0, 4096);
      return { changed: false, deferred: false, capturedPath: !!session._geminiTranscriptPath };
    }
    if (agentType === 'opencode' || agentType === 'codex') return { changed: false, deferred: false };
    if (agentType !== 'claude' || !['model', 'start'].includes(route)) return { changed: false, deferred: false };
    // A PostModelSwitch body becomes the durable switch receipt + its evidence. Every
    // other route keeps the existing observation path untouched.
    if (String(payload.hook_event_name || '').trim() === S.HOOK_POST_MODEL_SWITCH) {
      return recordSwitchEvent(session, owner, payload);
    }
    const observations = S.claudeHookModelObservations(owner, payload, now());
    if (!observations.length) return { changed: false, deferred: false };
    return runApply(session, { id: sessionId, owner, observations }, undefined, 'hook');
  }

  /*
   * The ONLY writer of an adoption grant. Called from the captured host-adoption finalization
   * boundary (server.js's routeLaunch.finalizeHostedAdoption `onCurrent`, after the lifecycle
   * attach succeeded and before the session is announced live) with the existing
   * actualOwnerIsCurrent validator. Returns true only when a fully validated grant was recorded;
   * a rejected (re-)registration also clears any weaker grant already held, so a half-validated
   * replacement can never publish under an older permission.
   */
  function registerAdoptedOwner(session, { adapter, isCurrentOwner } = {}) {
    const grant = qualifiedAdoptionOwner(session, adapter, isCurrentOwner);
    if (!grant) {
      if (session && typeof session === 'object') adoptedAuthorities.delete(session);
      diagnostic('adoption-authority-rejected', session?.id);
      return false;
    }
    adoptedAuthorities.set(session, grant);
    return true;
  }

  return {
    snapshot: psafeGeneration.snapshot, applyResult, observeHook, hydrate, registerAdoptedOwner, project: psafeGeneration.projectModelState,
    // The public authority envelope + its bounded signature, and the collector-health handoff
    // that `coding-agent-models` calls immediately after it actually stored (or refused) a checkpoint.
    publicFields, publicSignature, observeCollectorResult,
  };
}
exports.createCodingSessionModelRuntime = createCodingSessionModelRuntime;
