'use strict';

function purgeError(code, message, status = 503, retryable = false) {
  return Object.assign(new Error(message), { code, status, retryable });
}

function _requireAdapter(name, adapter, methods) {
  for (const method of methods) {
    if (typeof adapter?.[method] !== 'function') {
      throw purgeError('hard_delete_unavailable', `${name} purge adapter is unavailable`, 503);
    }
  }
}

function _assertVerified(name, result) {
  if (result?.absent === true || result?.verified === true) return;
  throw purgeError(`${name}_verification_failed`, `${name} did not verify prompt-family absence`, 503, true);
}

function createPromptPurgeCoordinator(deps = {}) {
  const dbOps = deps.dbOps;
  const memda = deps.memda;
  const sources = deps.sources;
  const transcripts = deps.transcripts;
  const capabilities = deps.capabilities;
  const peers = deps.peers;
  const backups = deps.backups;
  const media = deps.media;
  const sanitizer = deps.sanitizer;
  const afterPhaseBoundary = typeof deps.afterPhaseBoundary === 'function'
    ? deps.afterPhaseBoundary
    : null;

  _requireAdapter('database', dbOps, [
    'createIntent', 'startJob', 'setPhase', 'fence', 'purge', 'verify',
    'releaseFence', 'finalize', 'listPending',
  ]);
  _requireAdapter('Memda', memda, ['preflight', 'fence', 'purge', 'verify', 'releaseFence']);
  _requireAdapter('source', sources, ['resolve']);
  _requireAdapter('transcript', transcripts, ['purge', 'verify']);
  _requireAdapter('capability', capabilities, ['evaluate']);
  _requireAdapter('peer', peers, ['purge', 'verify']);
  _requireAdapter('backup', backups, ['purge', 'baseline', 'verify']);
  _requireAdapter('media', media, ['purge', 'verify']);
  _requireAdapter('sanitizer', sanitizer, ['run']);
  const inFlightJobs = new Map();

  async function resolvePlan({ conversationSessionId, sourceMessageId }, options = {}) {
    const upstream = await memda.preflight({ conversationSessionId, sourceMessageId });
    const closure = upstream?.closure;
    if (!closure || closure.absent) return { absent: true, closure: closure || null, impact: {} };
    const transcriptSources = await sources.resolve(closure);
    if (!Array.isArray(transcriptSources) || !transcriptSources.length) {
      throw purgeError('provider_rewriter_unavailable', 'No exact provider transcript owns this prompt family', 503);
    }
    const coveredConversationIds = new Set(transcriptSources
      .map((source) => String(source.conversationSessionId || '')).filter(Boolean));
    if ((closure.sessions || []).some((id) => !coveredConversationIds.has(String(id)))) {
      throw purgeError('provider_rewriter_unavailable', 'One or more exact provider transcripts are unavailable', 503);
    }
    if (transcriptSources.some((source) => source.active)) {
      throw purgeError('active_turn', 'Wait for active Memda turns to finish before deleting the prompt family', 423, true);
    }
    const ctmSessionIds = Array.from(new Set(transcriptSources.map((source) => String(source.ctmSessionId || '')).filter(Boolean))).sort();
    const readiness = await capabilities.evaluate({
      closure,
      transcriptSources,
      memda: upstream.readiness || {},
      legacyMigration: options.legacyMigration === true,
    });
    if (!readiness?.ready) {
      const error = purgeError('hard_delete_unavailable', 'Prompt deletion is unavailable until every managed store can verify removal', 503);
      error.remediation = Array.isArray(readiness?.reasons) ? readiness.reasons.slice(0, 12) : [];
      throw error;
    }
    return {
      absent: false,
      transcriptSources,
      readiness,
      closure: { ...closure, ctmSessionIds },
      impact: closure.impact || {},
    };
  }

  async function preflight(input) {
    const plan = await resolvePlan(input);
    if (plan.absent) return { absent: true, impact: {} };
    const intent = await dbOps.createIntent(plan.closure);
    return {
      absent: false,
      intentId: intent.intentId,
      generationEtag: intent.generationEtag,
      expiresAt: intent.expiresAt,
      impact: intent.impact || plan.impact,
      capability: { ready: true },
    };
  }

  async function preflightLegacy(input) {
    const plan = await resolvePlan(input, { legacyMigration: true });
    if (plan.absent) return { absent: true, impact: {} };
    const intent = await dbOps.createIntent(plan.closure);
    return {
      absent: false,
      intentId: intent.intentId,
      generationEtag: intent.generationEtag,
      expiresAt: intent.expiresAt,
      impact: intent.impact || plan.impact,
      capability: { ready: true },
    };
  }

  async function readiness(input) {
    try {
      const plan = await resolvePlan(input);
      return {
        ready: true,
        absent: plan.absent === true,
        reasons: [],
        impact: plan.impact || {},
      };
    } catch (error) {
      const reasons = Array.isArray(error?.remediation) && error.remediation.length
        ? error.remediation.map(String)
        : [String(error?.code || 'hard_delete_unavailable')];
      return {
        ready: false,
        absent: false,
        retryable: !!error?.retryable,
        reasons: Array.from(new Set(reasons)).slice(0, 12),
      };
    }
  }

  async function _runJob(job) {
    let fenced = false;
    try {
      if (!job) throw purgeError('purge_job_unavailable', 'Prompt purge job could not be started', 503, true);
      const closure = job.closure;
      const transcriptSources = await sources.resolve(closure);
      const coveredConversationIds = new Set(transcriptSources
        .map((source) => String(source.conversationSessionId || '')).filter(Boolean));
      if ((closure.sessions || []).some((id) => !coveredConversationIds.has(String(id)))) {
        throw purgeError('provider_rewriter_unavailable', 'One or more exact provider transcripts are unavailable', 503);
      }
      if (transcriptSources.some((source) => source.active)) {
        throw purgeError('active_turn', 'Wait for active Memda turns to finish before deleting the prompt family', 423, true);
      }

      await dbOps.setPhase(job.jobId, 'FENCING');
      const ctmGenerations = await dbOps.fence(job.jobId);
      fenced = true;
      await memda.fence({
        closure,
        expectedGenerations: closure.generations || {},
        jobId: job.jobId,
      });
      if (afterPhaseBoundary) await afterPhaseBoundary({ phase: 'FENCING', jobId: job.jobId, closure });
      await dbOps.setPhase(job.jobId, 'PURGING_LIVE_STORES');
      await transcripts.purge({ closure, transcriptSources, jobId: job.jobId });
      await memda.purge({ closure, expectedGenerations: closure.generations || {}, jobId: job.jobId });
      await dbOps.purge(job.jobId);
      if (afterPhaseBoundary) await afterPhaseBoundary({ phase: 'PURGING_LIVE_STORES', jobId: job.jobId, closure });

      await dbOps.setPhase(job.jobId, 'PURGING_PEERS');
      await peers.purge({ closure, ctmGenerations, jobId: job.jobId });
      if (afterPhaseBoundary) await afterPhaseBoundary({ phase: 'PURGING_PEERS', jobId: job.jobId, closure });
      await dbOps.setPhase(job.jobId, 'PURGING_BACKUPS');
      await backups.purge({ closure, jobId: job.jobId });
      if (afterPhaseBoundary) await afterPhaseBoundary({ phase: 'PURGING_BACKUPS', jobId: job.jobId, closure });
      await dbOps.setPhase(job.jobId, 'SANITIZING_MEDIA');
      await media.purge({ closure, jobId: job.jobId });
      const sanitization = await sanitizer.run({ closure, jobId: job.jobId });
      _assertVerified('physical_sanitization', sanitization);
      const baseline = await backups.baseline({ closure, jobId: job.jobId });
      _assertVerified('backup_baseline', baseline);
      if (afterPhaseBoundary) await afterPhaseBoundary({ phase: 'SANITIZING_MEDIA', jobId: job.jobId, closure });

      await dbOps.setPhase(job.jobId, 'VERIFYING');
      const verification = await Promise.all([
        transcripts.verify({ closure, transcriptSources, jobId: job.jobId }),
        memda.verify({ closure, jobId: job.jobId }),
        dbOps.verify(job.jobId),
        peers.verify({ closure, ctmGenerations, jobId: job.jobId }),
        backups.verify({ closure, jobId: job.jobId }),
        media.verify({ closure, jobId: job.jobId }),
      ]);
      ['transcript', 'memda', 'ctm', 'peer', 'backup', 'media']
        .forEach((name, index) => _assertVerified(name, verification[index]));
      if (afterPhaseBoundary) await afterPhaseBoundary({ phase: 'VERIFYING', jobId: job.jobId, closure });

      await memda.releaseFence({ closure, jobId: job.jobId });
      await dbOps.releaseFence(Object.keys(ctmGenerations || {}));
      fenced = false;
      await dbOps.finalize(job.jobId);
      if (typeof deps.broadcast === 'function') {
        await deps.broadcast({
          contentGenerationChanged: true,
          sessionIds: Object.keys(ctmGenerations || {}),
          generations: ctmGenerations || {},
        });
      }
      return { complete: true, impact: job.impact || {} };
    } catch (error) {
      if (job?.jobId && fenced) {
        try { await dbOps.setPhase(job.jobId, 'RETRYABLE_BLOCKED', error.code || 'purge_failed'); } catch {}
      }
      throw error;
    }
  }

  function runJob(job) {
    const jobId = String(job?.jobId || '');
    if (!jobId) return Promise.reject(purgeError('purge_job_unavailable', 'Prompt purge job is unavailable', 503));
    if (inFlightJobs.has(jobId)) return inFlightJobs.get(jobId);
    const pending = _runJob(job).finally(() => inFlightJobs.delete(jobId));
    inFlightJobs.set(jobId, pending);
    return pending;
  }

  async function execute(input) {
    let job;
    try {
      job = await dbOps.startJob({
        intentId: input.intentId,
        ifMatch: input.ifMatch,
        idempotencyKey: input.idempotencyKey,
      });
    } catch (error) {
      if (error?.code !== 'purge_intent_expired') throw error;
      const upstream = await memda.preflight({
        conversationSessionId: input.conversationSessionId,
        sourceMessageId: input.sourceMessageId,
      });
      if (upstream?.closure?.absent === true) {
        return { complete: true, alreadyAbsent: true, impact: {} };
      }
      throw error;
    }
    return runJob(job);
  }

  async function resumePending() {
    const jobs = await dbOps.listPending();
    const results = [];
    for (const job of Array.isArray(jobs) ? jobs : []) {
      try {
        results.push({ jobId: job.jobId, complete: (await runJob(job)).complete === true });
      } catch (error) {
        results.push({ jobId: job.jobId, complete: false, error: String(error?.code || 'purge_failed') });
      }
    }
    return results;
  }

  return { execute, preflight, preflightLegacy, readiness, resolvePlan, resumePending };
}

module.exports = { createPromptPurgeCoordinator, purgeError };
