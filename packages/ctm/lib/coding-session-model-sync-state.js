'use strict';

/*
 * The private, per-factory model-SCAN state of createCodingAgentModelSync, extracted whole.
 *
 * This is the object-keyed bookkeeping the ordinary model-sync scheduler used to keep inline: the
 * per-OBJECT completion token, the acknowledged native-scan checkpoint, the pending-recovery flag, the
 * accepted checkpoint transition, the RAW provider-source inputs / stable binding / in-flight fence, the
 * private MAIN ACK store, the bounded collector-health handoff, and the skip-cache
 * signature/completion state -- the completion-signature map, the opencode source-revision map, the ONE
 * signature builder, the captured-currentness predicate and the completion recorder. The parent still
 * owns the scheduler -- its loops, batches of eight, the environment-derived signature TTL, generation
 * and in-flight/rerun admission, diagnostics, title persistence and the applier -- and injects its
 * existing callbacks here. Nothing in this module owns a policy of its own.
 *
 * The invariants below are moved literally, not re-derived:
 *   - the identity token is a Symbol per session OBJECT, so an equal-fields REPLACEMENT cannot inherit
 *     another object's completion (and the WeakMap keeps no strong reference to it);
 *   - a checkpoint is stored only for THIS request's input revision, the exact live object/owner and the
 *     stable source binding, and only through the PURE closed-schema checkpoint validators;
 *   - the STABLE binding deliberately EXCLUDES the mtime (an ordinary append must stay continuable)
 *     while the IN-FLIGHT fence INCLUDES it (a source that moved during the await is rejected), and the
 *     mtime still feeds the skip-cache signature built below via signatureSourceValues;
 *   - the transition is validated against the PRIVATE prior MAIN itself put on this request, never a
 *     worker-supplied one;
 *   - the bounded collector-health handoff runs on the REAL stored boolean (even for a null outcome), and
 *     only a stored checkpoint may move the pending-recovery flag -- a rejected or superseded page cannot
 *     clear an unfinished recovery;
 *   - a completion signature is a claim about ONE session OBJECT (its stored record carries the per-object
 *     token), stamped per key with the parent's own slice clock, and it is ONLY refreshed for a context
 *     whose owner, source and live batch still hold.
 *
 * There is NO filesystem, database, scanner, owner mutation, queue or scheduler here: every input is a
 * pure projection of objects already in hand, plus the injected runtime callbacks (including the
 * env-derived TTL rule, which stays in the parent). The generation callback is a thunk and is never
 * invoked during construction, and neither is any other injected callback.
 */

// Validation comes from the PURE checkpoint leaf, never by transitively loading the scanner's
// transcript I/O just to decode a cursor. The scanner still re-exports the normalizer for its own API.
const { normalizeModelScanCheckpoint, normalizeModelScanCheckpointTransition } = require('./coding-session-model-scan-checkpoint');

// `liveSession`/`fileMtime`/`modelArgValue`/`now` are injected under the parent factory's own local
// names so the moved implementation below stays textually identical to the inline version it replaces.
function createCodingSessionModelSyncState({
  modelProviderEnv, sameOwner, liveSession: _liveSession, fileMtime: _modelSyncFileMtime, modelStateRuntime, currentGeneration,
  modelArgValue: _modelArgValue, now: nowForSlice,
}) {
  /*
   * A completion signature is a claim about ONE session OBJECT. Keyed by id alone, a REPLACEMENT
   * object with identical fields inherited the old signature and the ordinary tick skipped it -- so a
   * replaced session was never re-resolved. A private WeakMap of per-object tokens (no strong reference to
   * the old object, so nothing leaks and the existing id cleanup still applies) makes the skip require the
   * same object identity.
   */
  const modelSyncSessionTokens = new WeakMap();
  function _sessionIdentityToken(session) {
    let token = modelSyncSessionTokens.get(session);
    if (!token) { token = Symbol('model-sync-session'); modelSyncSessionTokens.set(session, token); }
    return token;
  }
  /*
   * The acknowledged native-scan checkpoint for a session, keyed by the ACTUAL session OBJECT.
   * It lives on the session object identity (never on a session id, never on a serialized field), so a
   * replaced session object, a new process generation, a new provider thread or a retargeted
   * transcript root cannot inherit another object's progress: the WeakMap entry dies with the object.
   * The value also carries the owner tuple and provider source binding it was written under, and the
   * entry is re-checked against the CURRENT context before it is ever put on an outgoing item.
   */
  const modelScanCheckpoints = new WeakMap();
  // Sessions whose acknowledged scan still has runnable work (a missing facet, a pending append). They
  // are re-probed by the ORDINARY scheduler tick even when the signature is fresh -- never by a tight
  // rerun loop, which is forbidden as a way to "ask for more pages".
  const modelScanPending = new WeakSet();
  /*
   * The ALREADY-ACCEPTED transition descriptor (normalizeModelScanCheckpointTransition's frozen
   * {reset,first,revision}) for the context whose checkpoint was actually stored. It is retained
   * privately here -- the same boundary that stores the cursor -- so the health handoff can retire
   * accumulated prior scan evidence on a validated RESET without inventing a second mtime/path/anchor
   * reset algorithm. Keyed by the per-tick context object, so it dies with the tick.
   */
  const modelScanTransitions = new WeakMap();

  /*
   * The PURE provider-source inputs a checkpoint's offsets are relative to.
   * The mtime alone cannot express "the transcript moved": when the hook path, the jsonl path, the
   * provider root env or the resume id changes, the session's SOURCE changed even though the old
   * signature is still fresh, and a signature that ignored them would suppress the re-probe until the
   * TTL expired.
   */
  function signatureSourceValues(session) {
    return [
      String(session?._claudeHookTranscriptPath || ''), String(session?.jsonlPath || ''),
      String(session?.cwd || (session?.meta && session.meta.cwd) || ''),
      String(session?._providerResumeId || ''),
      JSON.stringify(modelProviderEnv(session)),
    ];
  }

  /*
   * The skip-cache state, moved here whole. `modelSyncSignatures` is keyed by session id and
   * its record carries the per-OBJECT token (a completion is a claim about one object), stamped with the
   * parent's slice clock PER KEY -- a global timestamp let any session's successful resolve refresh every
   * other key's TTL, so a stale entry could never expire while other sessions kept resolving.
   * `modelSyncSourceRevisions` is the last acknowledged opencode scan revision per id.
   *
   * The maps themselves never leave this module: the parent asks for a record, the live key list and the
   * two-map delete, and reads the normalized revision string -- it can neither hold nor replace a map.
   */
  const modelSyncSignatures = new Map(); // id -> { sig, at, token }
  const modelSyncSourceRevisions = new Map();

  // The exact previous normalized source revision recorded for an id ('' when none was recorded). It is
  // ALSO what the signature embeds for opencode, so the request item and the signature cannot disagree.
  function knownSourceRevision(id) {
    return String(modelSyncSourceRevisions.get(String(id)) || '');
  }

  function signature(session, agentType) {
    const owner = modelStateRuntime?.snapshot(session, agentType) || null;
    return JSON.stringify([
      agentType,
      _modelSyncFileMtime(session),
      agentType === 'opencode' ? knownSourceRevision(session?.id) : '',
      String(session?.model_provider || ''),
      String(session?.model_id || ''),
      String(session?.model_source || ''),
      Number(session?.model_observed_at || 0),
      String(session?.label || ''),
      String(session?._claudeSessionId || session?.agentSessionId || ''),
      /*
       * The PURE provider-source inputs a checkpoint's offsets are relative to.
       * The mtime alone cannot express "the transcript moved": when the hook path, the jsonl path, the
       * provider root env or the resume id changes, the session's SOURCE changed even though the old
       * signature is still fresh, and a signature that ignored them would suppress the re-probe until the
       * TTL expired.
       */
      ...signatureSourceValues(session),
      agentType === 'gemini' ? String(_modelArgValue(session?.args) || '') : '',
      owner?.providerSessionId || '', owner?.processGeneration ?? '',
    ]);
  }

  // The full captured currentness proof used before an apply, after its awaited persistence and by every
  // prune/cache decision: the live session OBJECT, the exact owner tuple and the captured signature.
  function contextIsCurrent(context) {
    return _liveSession(context.sessionKey) === context.session && (!modelStateRuntime || sameOwner(modelStateRuntime.snapshot(context.session, context.agentType), context.ownerSnapshot))
      && signature(context.session, context.agentType) === context.capturedSignature;
  }

  /*
   * `cacheCompleted` records "this source has been resolved", and it is what lets the next
   * ordinary tick SKIP the probe -- so the applier only calls this for a context proven still current
   * (live object, exact owner, source-only signature, live batch). The opencode revision is recorded
   * first so the next request item and the next signature agree on it, and the signature is recomputed
   * AFTER that write, exactly as before.
   */
  function cacheCompletedContext(context) {
    const id = String(context.session.id);
    if (context.agentType === 'opencode' && context.nextSourceRevision) {
      modelSyncSourceRevisions.set(id, context.nextSourceRevision);
    }
    modelSyncSignatures.set(id, {
      sig: signature(context.session, context.agentType),
      at: nowForSlice(),
      token: _sessionIdentityToken(context.session),
    });
  }

  // The stored completion record for an id (the ACTUAL record, never a copy) or undefined when this id
  // has never completed. Callers test its truthiness and read `.sig`/`.at`/`.token`.
  function cachedSignature(id) {
    return modelSyncSignatures.get(id);
  }

  // A SNAPSHOT of the live completion keys, so the caller can delete while iterating and can never
  // mutate the map itself.
  function signatureKeys() {
    return [...modelSyncSignatures.keys()];
  }

  // Retire BOTH per-id entries for a dead session. The caller keeps its own id-cleanup duties (the
  // model-truth ledger) alongside this.
  function forgetSignature(id) {
    modelSyncSignatures.delete(id);
    modelSyncSourceRevisions.delete(id);
  }

  /*
   * A checkpoint names offsets INSIDE one provider source, so the owner
   * tuple alone is not enough to reuse it: a session whose transcript path, provider root/config,
   * resume id or working directory moved is a DIFFERENT source even under the same owner. The binding
   * is derived PURELY from inputs already in hand (session fields, the owner snapshot and the item's
   * provider env) -- main performs no filesystem or database lookup to build it -- and it is compared
   * both before an outgoing item is given a checkpoint and again before an acknowledged one is stored.
   */
  /*
   * The RAW, PURE source inputs of one session: everything a checkpoint's
   * offsets are relative to that can be read off the session object (plus the path this tick
   * PREFETCHED), with no filesystem and no database access. `modelProviderEnv` is a pure projection of
   * the session, so calling it again after an await is free -- while reading the OLD captured item's
   * env/path would freeze the binding to the values that happened to be current before the await, which
   * is exactly the case a moved provider root has to be caught in.
   */
  function _rawScanSourceInputs(session, context, prefetchedPath) {
    const env = (typeof modelProviderEnv === 'function' ? modelProviderEnv(session) : null) || {};
    return {
      agentType: context.agentType,
      ctmSessionId: context.ownerSnapshot ? context.ownerSnapshot.ctmSessionId : '',
      providerSessionId: context.ownerSnapshot ? context.ownerSnapshot.providerSessionId : '',
      processGeneration: context.ownerSnapshot ? context.ownerSnapshot.processGeneration : null,
      hookPath: String(session?._claudeHookTranscriptPath || ''),
      jsonlPath: String(session?.jsonlPath || ''),
      prefetchedPath: String(prefetchedPath || ''),
      resumeId: String(session?._providerResumeId || session?._claudeSessionId || ''),
      cwd: String(session?.cwd || (session?.meta && session.meta.cwd) || ''),
      fileMtime: _modelSyncFileMtime(session),
      env,
    };
  }

  /*
   * TWO lifetimes, deliberately different.
   *
   * `_scanSourceBinding` is the STABLE cross-tick identity of a provider source: exact owner, root,
   * path, resume id, cwd and provider env. It must NOT include the volatile file mtime or size, because
   * an ordinary APPEND changes both -- including the mtime would retire the accepted checkpoint on every
   * appended turn and make append continuation unreachable through production main even though the
   * scanner itself can prove the append.
   *
   * `_scanSourceFence` is the IN-FLIGHT guard for one resolver/persist round-trip: it adds the mtime the
   * item was built with, so a source (or mtime) that moves while the worker or the store is awaiting is
   * rejected instead of being acknowledged. The mtime also stays in the parent's signature, which is what
   * makes an ordinary append schedule an ordinary probe at all.
   */
  function _scanSourceBinding(inputs) {
    const env = (inputs && inputs.env) || {};
    return JSON.stringify([
      inputs.agentType, inputs.ctmSessionId, inputs.providerSessionId, inputs.processGeneration,
      inputs.hookPath, inputs.jsonlPath, inputs.prefetchedPath, inputs.resumeId, inputs.cwd,
      env.HOME || '', env.CLAUDE_CONFIG_DIR || '', env.CODEX_HOME || '', env.CTM_CODEX_SESSIONS_DIR || '',
      env.GEMINI_CLI_HOME || '', env.OPENCODE_DATA_DIR || '', env.XDG_DATA_HOME || '',
    ]);
  }

  function _scanSourceFence(inputs) {
    return `${_scanSourceBinding(inputs)}|mtime:${Number(inputs && inputs.fileMtime) || 0}`;
  }

  function _scanBindingFor(session, context) {
    const stored = modelScanCheckpoints.get(session);
    if (!stored) return null;
    /*
     * A DELIBERATE invalidation is authoritative. A checkpoint whose owner or
     * source binding no longer matches this context is not "not applicable, keep it for later": the
     * cursor AND the pending-recovery flag it justified are both retired, or a retired source could keep
     * forcing ordinary probes (or worse, be inherited again if the session object is reused).
     */
    if (!sameOwner(stored.owner, context.ownerSnapshot) || stored.sourceBinding !== context.sourceBinding) {
      modelScanCheckpoints.delete(session);
      modelScanPending.delete(session);
      return null;
    }
    return stored;
  }

  function _rememberScanCheckpoint(context, outcome) {
    // Returns true ONLY when a normalized checkpoint was actually stored for this exact context. The
    // caller keys the pending-recovery flag off THAT, never off the raw outcome word.
    if (outcome?.scanProgressAccepted !== true) return false;
    const result = context.result;
    if (!result || typeof result !== 'object') return false;
    // Only the runtime's explicit acceptance, for THIS context's request revision, may advance it, and
    // the revision is an INTEGER (or null for an initial scan) -- never string-coerced.
    if (result.modelScanInputRevision !== context.scanInputRevision) return false;
    if (!sameOwner(result.owner, context.ownerSnapshot) || _liveSession(context.sessionKey) !== context.session) return false;
    /*
     * Re-derive the IN-FLIGHT fence from the CURRENT session: a provider
     * path/root/resume id/cwd -- or the mtime this item was built with -- that moved during the resolver
     * or the persist is a different source state, and its cursor must not be acknowledged. The prefetched
     * effective path is carried with the inputs, so this re-derivation is still pure (no second FS/DB
     * resolver call on main), and the STORED binding stays the stable, append-tolerant one.
     */
    const currentInputs = _rawScanSourceInputs(context.session, context, context.scanItem && context.scanItem.claudeJsonlPath);
    if (context.sourceFence !== undefined) {
      if (_scanSourceFence(currentInputs) !== context.sourceFence) return false;
    } else if (_scanSourceBinding(currentInputs) !== context.sourceBinding) return false;
    // The wire checkpoint is untrusted: only a checkpoint that survives the closed-schema validator is
    // stored, and the validator already returns a deep-frozen exact clone.
    const validated = normalizeModelScanCheckpoint(result.modelScanCheckpoint, result.owner);
    if (!validated) return false;
    if (typeof context.scanInputRevision === 'number' && !(validated.revision > context.scanInputRevision)) return false;
    /*
     * A well-formed checkpoint is not yet an ACCEPTABLE one. The transition is validated against
     * the checkpoint MAIN ITSELF put on this request (private, captured before the resolver call) -- never
     * against a prior the worker supplies -- so a returned cursor cannot claim a forward prefix it never
     * covered, cannot move the fixed frontier, and cannot lose the contiguous endpoint it already had.
     * Only a legitimate transition may store an acknowledgement or move the pending flag.
     */
    const capturedPrior = (context.scanItem && context.scanItem.modelScanCheckpoint) || null;
    const transition = normalizeModelScanCheckpointTransition(capturedPrior, result.modelScanCheckpoint);
    if (!transition) return false;
    // Retain the ACCEPTED descriptor for the health handoff (see modelScanTransitions above).
    modelScanTransitions.set(context, transition);
    modelScanCheckpoints.set(context.session, {
      owner: context.ownerSnapshot,
      sourceBinding: context.sourceBinding,
      revision: validated.revision,
      checkpoint: validated,
    });
    return true;
  }

  /*
   * The SOURCE-ONLY currentness proof the applier re-runs after its awaited
   * persistence. It is deliberately NOT _contextIsCurrent (which stays in the parent): the projection
   * fields that apply rewrites are not part of it, so a correct apply cannot invalidate itself.
   */
  function _scanSourceStillCurrent(context) {
    return _liveSession(context.sessionKey) === context.session
      && (!modelStateRuntime || sameOwner(modelStateRuntime.snapshot(context.session, context.agentType), context.ownerSnapshot))
      // The IN-FLIGHT fence (raw inputs + the mtime the item was built with), not the stable binding: a
      // persistence window in which the source moved must not be treated as current.
      && _scanSourceFence(_rawScanSourceInputs(context.session, context, context.scanItem && context.scanItem.claudeJsonlPath))
        === context.sourceFence;
  }

  /*
   * The provider-source binding is captured BEFORE the resolver call and re-derived after it from
   * the CURRENT session, so a path/root/resume-id/cwd that moved during the await cannot inherit
   * this cursor. The binding hashes the RAW inputs plus the path this tick prefetched; the
   * prefetched path is also carried on the item as the EFFECTIVE path, which is why the
   * re-derivation still needs no second FS/DB resolver call.
   */
  function captureItem(context, item, prefetchedPath) {
    context.scanItem = item;
    const sourceInputs = _rawScanSourceInputs(context.session, context, prefetchedPath);
    // STABLE identity (no mtime) for cross-tick checkpoint reuse, and the IN-FLIGHT fence (with the
    // mtime this item was built with) for the post-await comparison.
    context.sourceBinding = _scanSourceBinding(sourceInputs);
    context.sourceFence = _scanSourceFence(sourceInputs);
    // The request revision is captured on the CONTEXT before the resolver call, so the result can
    // only be accepted against the checkpoint this very request was issued with.
    const binding = _scanBindingFor(context.session, context);
    if (binding) {
      item.modelScanCheckpoint = binding.checkpoint;
      context.scanInputRevision = binding.revision;
    }
  }

  // The MAIN acknowledgement + bounded collector-health handoff, in the exact order the inline callback
  // used (runtime ACK for THIS request/input revision, actual object/owner/source fence, closed-schema
  // checkpoint with a strictly advanced revision, PRIVATE captured-prior transition, real boolean).
  function observeProgress(context, outcome) {
    const stored = _rememberScanCheckpoint(context, outcome);
    /*
     * The collector-health handoff runs AFTER the ACTUAL main
     * store above (its real boolean, never a mock) and BEFORE the early `return false` guard below, so
     * a current-owner read/store/queue failure can update bounded health even though it stored no
     * checkpoint. The runtime then re-checks the captured currentness IMMEDIATELY before it mutates or
     * broadcasts health; a superseded context is handed a null outcome here and publishes nothing.
     * Only `checkpointStored === true` can establish an acknowledged SCANNER read.
     */
    if (typeof modelStateRuntime?.observeCollectorResult === 'function') {
      modelStateRuntime.observeCollectorResult(context.session, context.result, outcome, {
        checkpointStored: stored === true,
        transition: modelScanTransitions.get(context) || null,
        sourceBinding: context.sourceBinding,
        // The private currentness proof: the SAME source-only fence the applier uses (never
        // _contextIsCurrent, whose projection fields a valid apply rewrites), plus the live batch.
        currentness: () => _liveSession(context.sessionKey) === context.session
          && sameOwner(modelStateRuntime.snapshot(context.session, context.agentType), context.ownerSnapshot)
          && _scanSourceStillCurrent(context)
          && (!Number.isSafeInteger(context.generation) || context.generation === currentGeneration()),
      });
    }
    // A partial scan that still has runnable work keeps its recovery pending, so the
    // NEXT ordinary scheduler probe must resolve it even when the old signature is still fresh --
    // without ever asking for a tight rerun loop just to read more pages.
    //
    // A REJECTED outcome must not clear an unfinished recovery either. An
    // unacknowledged page (queue refusal, store failure, invalid checkpoint, supersession) leaves the
    // pending flag exactly as it was, so a fresh signature cannot suppress recovery until the TTL.
    //
    // Progress is only ever cleared by an ACCEPTED checkpoint that also reports
    // no work left. The pending flag follows the STORED result, not the raw outcome word, so a
    // wrong-revision or wrong-source acknowledgement cannot move scheduling at all -- and a deliberate
    // owner/source invalidation (which is what leaves no binding for this session object) clears both.
    if (!stored) return false;
    if (outcome.scanPending === true) modelScanPending.add(context.session);
    else modelScanPending.delete(context.session);
    // The applier must know whether the checkpoint was REALLY stored, so an OFFERED page
    // can only refresh the completion cache on an actual private-store acceptance.
    return true;
  }

  /*
   * The settled surface of this private factory: the per-OBJECT completion token, the ordinary-tick
   * recovery probe, the pre-await capture/decorate step, the post-await SOURCE-ONLY currentness proof,
   * the ACK/checkpoint/transition/health/pending handoff, and the skip-cache cluster (the ONE signature
   * builder, the captured-currentness predicate, the completion recorder, and the record/key/delete
   * accessors that replace the parent's direct map access). `signatureSourceValues` stays internal: the
   * signature builder is its only caller, and its five-value order is part of the signature.
   */
  return {
    identityToken: _sessionIdentityToken,
    isPending: (session) => modelScanPending.has(session),
    captureItem,
    sourceStillCurrent: _scanSourceStillCurrent,
    observeProgress,
    signature,
    contextIsCurrent,
    cacheCompletedContext,
    cachedSignature,
    signatureKeys,
    forgetSignature,
    knownSourceRevision,
  };
}

module.exports = { createCodingSessionModelSyncState };
