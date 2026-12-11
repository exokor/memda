'use strict';

// Brain retention: the ONE table of prune steps and their env-tunable TTLs. runBrainRetention (in-process
// callers) iterates it; the scheduler job (brainRetentionJob) sends each `owner` step to the brain owner as
// its own short op (runBrainRetentionStep) so the single brain writer is never held for the whole sweep.
// Orphan embeddings are not an owner step: that sweep already reaches the owner as one short
// embeddingsDeleteForEntity op per orphan entity.

function createRetentionSteps(fns) {
  const { ttl } = fns;
  const BRAIN_RETENTION_STEPS = Object.freeze([
    { key: 'pending_questions', owner: true, run: (o) => fns.pruneStalePendingQuestions({ retentionDays: ttl('MEMDA_RETAIN_QUESTIONS_DAYS', 30), ...o }).deleted },
    { key: 'activity_log', owner: true, run: (o) => fns.pruneActivityLog({ retentionDays: ttl('MEMDA_RETAIN_ACTIVITY_DAYS', 30), ...o }).deleted },
    { key: 'skill_executions', owner: true, run: (o) => fns.pruneSkillExecutions({ retentionDays: ttl('MEMDA_RETAIN_SKILL_EXEC_DAYS', 30), ...o }).deleted },
    // The `initiative_log` and `task_runs` steps are gone with
    // their tables (migration 97). Both were already unwritten — the task engine and
    // the initiative loop had already died — so nothing needs reclaiming.
    { key: 'superseded_knowledge', owner: true, run: async () => (await fns.pruneSupersededKnowledge()).deleted },
    { key: 'knowledge_recall', owner: true, run: () => fns.pruneKnowledgeRecall().deleted },
    { key: 'model_usage_ledger', owner: true, run: (o) => fns.pruneModelUsageLedger({ retentionDays: ttl('MEMDA_RETAIN_MODEL_USAGE_DAYS', 90), maxRows: ttl('MEMDA_RETAIN_MODEL_USAGE_ROWS', 200000), ...o }).deleted },
    { key: 'orphan_embeddings', owner: false, run: async (o) => (await fns.pruneOrphanEmbeddings({ batchSize: o.batchSize })).deleted },
  ]);

  // Runs every step in order; a failing step is recorded as `err:<message>` for that table only.
  async function sweep(execStep, opts = {}) {
    const out = {};
    for (const step of BRAIN_RETENTION_STEPS) {
      try { out[step.key] = await execStep(step, opts); } catch (e) { out[step.key] = `err:${e.message}`; }
    }
    return out;
  }

  // One owner op: a single retention table, by key.
  async function runBrainRetentionStep(key, opts = {}) {
    const step = BRAIN_RETENTION_STEPS.find((s) => s.key === key);
    if (!step) throw new Error(`runBrainRetentionStep: unknown retention step ${String(key)}`);
    return await step.run(opts || {});
  }

  return {
    BRAIN_RETENTION_STEPS,
    runBrainRetentionStep,
    runBrainRetention: (opts = {}) => sweep((step, o) => step.run(o), opts),
    // The scheduler job body: `brainWrite` routes each owner step to the brain owner (or runs it directly
    // when this process holds the brain read-write).
    brainRetentionJob: (brainWrite, opts = {}) => sweep(
      (step, o) => (step.owner ? brainWrite('runBrainRetentionStep', step.key, o) : step.run(o)), opts),
  };
}

module.exports = createRetentionSteps;
