'use strict';
const S = require('../state');



function createDurableModelResultApplier({ modelStateRuntime, isCurrent, isOwnerCurrent, refreshSignature, reportDiagnostic, cacheCompleted, persistTitleBatch, normalizeTitle, broadcastSessionList, observeScanProgress, isSourceCurrent, currentGeneration }) {
  return async function applyDurableModelResults(contexts, generation) {
    const intents = [];
    for (const context of contexts) {
      if (!isCurrent(context) || !context.result) continue;
      const a = context.result.owner; const b = context.ownerSnapshot;
      if (context.result.id !== String(context.session.id) || !a || !b || a.ctmSessionId !== b.ctmSessionId || a.agentType !== b.agentType || a.providerSessionId !== b.providerSessionId || a.processGeneration !== b.processGeneration) {
        const why = [context.result.reason, context.result.ownerRejection].filter((value) => typeof value === 'string' && value).join(' ');
        reportDiagnostic('resolver-owner-mismatch', why ? { message: why } : null, generation, { id: context.session.id });
        continue;
      }
      /*
       * The SAME captured currentness proof the post-await checks
       * below use is handed to the runtime as its PRIVATE liveness predicate, so a replacement object,
       * a moved provider source or an invalidated batch is re-checked before and after every owner
       * request and immediately before the projection/broadcast/native-selection notification. A write
       * already issued may still land as historical durable evidence, but nothing later runs against
       * the new source. It is a closure — never serialized, never read out of result/hook/client JSON.
       */
      const stillCurrent = () => isOwnerCurrent(context)
        && (typeof isSourceCurrent === 'function' ? isSourceCurrent(context) : true)
        && (!Number.isSafeInteger(context.generation)
          || context.generation === (typeof currentGeneration === 'function' ? currentGeneration() : generation));
      const outcome = await modelStateRuntime.applyResult(context.session, context.result, stillCurrent);
      // The CURRENT owner is re-checked, and an acknowledged checkpoint is saved, BEFORE
      // the deferred early-continue below -- a partial page that made safe progress must not lose it
      // just because it is (correctly) still deferred. A superseded context is passed nothing at all.
      // The recheck is the FULL current context -- live session object, owner
      // tuple and generation -- not just the owner, because the acknowledgement is a durable cursor.
      /*
       * The acknowledgement is a DURABLE CURSOR, so it is fenced by the
       * SOURCE as it stands after the awaited persistence -- not by two integers captured before it.
       * `context.generation === generation` compares the batch number the context was built with against
       * the batch number this pass was handed: both were captured before the await, so a superseded batch
       * or a provider source that moved during it is invisible to that comparison.
       *
       * The live checks below therefore run AFTER the await, and the source one is a PURE SOURCE-ONLY
       * signature. It must not be `_contextIsCurrent`: that signature also hashes the projection fields
       * (model_id/source/observed_at) which THIS apply legitimately rewrites, so reusing it would
       * self-invalidate correct progress.
       */
      const ownerCurrent = isOwnerCurrent(context);
      const liveGeneration = typeof currentGeneration === 'function' ? currentGeneration() : generation;
      const sourceCurrent = typeof isSourceCurrent === 'function' ? isSourceCurrent(context) : true;
      // A context that carries no batch number at all (a direct-construction harness) is not "superseded";
      // a context that carries one must still BE the live batch after the awaited persistence.
      const generationCurrent = !Number.isSafeInteger(context.generation) || context.generation === liveGeneration;
      const scanContextCurrent = ownerCurrent && sourceCurrent && generationCurrent;
      const scanOffered = context.result.modelScanCheckpoint !== undefined || context.result.modelScanInputRevision !== undefined;
      // A SUPERSEDED outcome is handed over as null, like any other ineligible context.
      const scanStored = typeof observeScanProgress === 'function'
        ? observeScanProgress(context, scanContextCurrent && outcome?.reason !== 'superseded' ? outcome : null)
        : undefined;
      /*
       * The acknowledgement is not the only effect that must be fenced. `cacheCompleted` records
       * "this source has been resolved", and it is what lets the next ordinary tick SKIP the probe -- so a
       * result whose source moved during the awaited persistence must not refresh the signature or cache
       * completion for the NEW source, or the correction never gets a chance to run. The fence is the full
       * currentness proof: live session object, exact owner, source-only signature and the live batch (a
       * deferred/partial result never reaches cacheCompleted either).
       */
      if (outcome?.deferred || !scanContextCurrent) continue;
      /*
       * A scanner page may only refresh the completion cache/signature when its checkpoint was
       * ACTUALLY stored for this context (not merely accepted by the runtime, and never on a no-ack, a wrong
       * token or an invalid transition). Legacy, non-scanner callers keep their previous behaviour.
       */
      if (scanOffered && scanStored !== true) continue;
      context.capturedSignature = refreshSignature(context.session, context.agentType);
      if (context.agentType === 'opencode' && context.result.sourceRevision) context.nextSourceRevision = String(context.result.sourceRevision);
      cacheCompleted(context);
      if (context.agentType === 'codex') { // The thread name is decided on every completed probe, never once
        context.needsTitleDecision = true;
        intents.push({ id: context.session.id, agentType: 'codex', generation, capturedSignature: context.capturedSignature,
          agentSessionId: context.ownerSnapshot.providerSessionId, liveLabel: normalizeTitle(context.session.label),
          ...(context.result.codexTitle ? { title: normalizeTitle(context.result.codexTitle) } : {}) });
      }
    }
    if (!intents.length) return { rerun: false };
    let persisted;
    try { persisted = await persistTitleBatch(intents, generation); }
    catch (error) { reportDiagnostic('owner-unavailable', error, generation, intents[0]); return { rerun: false }; }
    if (!persisted || persisted.skipped || Number(persisted.generation) !== generation) { reportDiagnostic('owner-unavailable', persisted?.skipped || null, generation, intents[0]); return { rerun: false }; }
    const byId = new Map((persisted.entries || []).map((entry) => [String(entry.id), entry])); let titleChanged = false;
    for (const context of contexts) {
      if (!context.needsTitleDecision || !isCurrent(context)) continue;
      const entry = byId.get(String(context.session.id));
      if (!entry || Number(entry.generation) !== generation || entry.capturedSignature !== context.capturedSignature) continue;
      if (entry.titleApplied && entry.title && entry.titleKind !== 'live') { const label = `Codex: ${entry.title}`; if (context.session.label !== label) { context.session.label = label; titleChanged = true; } }
      if (entry.titleSynced) cacheCompleted(context);
    }
    if (titleChanged && typeof broadcastSessionList === 'function') broadcastSessionList(false, { reason: 'model-title-apply' });
    return { rerun: false };
  };
}
exports.createDurableModelResultApplier = createDurableModelResultApplier;
