const brain = require('../brain');
const errorSink = require('../lib/error-sink');
const { brainWrite } = require('./brain-write');

async function generateDailySummary(opts = {}) {
  const now = typeof opts.now === 'function' ? opts.now() : (opts.now ?? Date.now());
  const today = new Date(now).toISOString().slice(0, 10);

  // Check if summary already exists for today
  const existing = brain.getDailySummary(today);
  if (existing) return existing;

  // Get brain stats
  const stats = brain.getBrainStats();

  // Query the exact UTC day directly. Unrelated Slack/mail rows must not crowd
  // coding journals out of the bounded narrative input.
  const dailyJournals = brain.listDailyCodingJournals(today, { limit: 40 });

  let summaryText;
  let generation = { generated: false, journalCount: dailyJournals.length, reason: opts.fallbackReason || 'deterministic_fallback' };
  if (opts.generateFn) {
    const generated = await opts.generateFn(dailyJournals, stats);
    if (generated && typeof generated === 'object') {
      summaryText = generated.text;
      generation = {
        generated: generated.generated === true,
        journalCount: Number(generated.journalCount) || 0,
        reason: generated.reason || '',
        error: generated.error || '',
        model: generated.model || '',
      };
    } else {
      summaryText = generated;
      generation = { generated: true, journalCount: dailyJournals.length };
    }
  } else {
    summaryText = require('../memory/daily-summary-generator').buildJournalFallback(dailyJournals);
  }

  if (!String(summaryText || '').trim()) {
    summaryText = require('../memory/daily-summary-generator').buildJournalFallback(dailyJournals);
    generation = { ...generation, generated: false, reason: generation.reason || 'empty_summary' };
  }

  const storedStats = { ...stats, daily_summary_generation: generation };
  const result = await brainWrite('insertDailySummary', today, summaryText, storedStats);
  return {
    id: result.id, date: today, summary: summaryText, stats: JSON.stringify(storedStats),
    generation_error: generation.error || '', generated: generation.generated,
  };
}

async function runOnce(opts = {}) {
  const { shouldRunLoop, skipped } = require('./loop-precheck');
  const pre = typeof opts.precheck === 'function' ? opts.precheck() : shouldRunLoop({ loopName: 'reflect' });
  let fallbackReason = String(opts.fallbackReason || '');
  const failures = { stale_retractions: 0 };
  if (!pre.run) {
    if (opts.allowProviderFallback && pre.reason === 'no-provider') {
      fallbackReason = fallbackReason || 'no-provider';
    } else {
    if (pre.reason === 'no-provider' && !runOnce._pauseLogged) {
      console.log('[reflect] No AI provider available -- pausing');
      runOnce._pauseLogged = true;
    }
    return skipped({ loopName: 'reflect', reason: pre.reason });
    }
  }
  if (runOnce._pauseLogged) {
    console.log('[reflect] Provider available -- resuming');
    runOnce._pauseLogged = false;
  }

  // Get checkpoint
  const checkpoint = brain.getCheckpoint('reflect');
  const lastRunAt = checkpoint ? checkpoint.last_run_at : null;

  // Count new memories since last reflect. Use a DB COUNT — listMemories(...).length
  // pulled every matching row (content blobs and all) just to count them, a full
  // materialization on a large brain.
  const sinceOpts = lastRunAt ? { since: lastRunAt } : {};
  const memoriesSinceLastReflect = brain.countMemories(sinceOpts);

  // Count pending questions (DB COUNT, not a full materialization)
  const pendingQuestions = brain.countQuestions({ status: 'pending' });

  // Update checkpoint
  await brainWrite('upsertCheckpoint', 'reflect', {
    metadata: JSON.stringify({
      memories_since_last: memoriesSinceLastReflect,
      pending_questions: pendingQuestions,
    }),
  });

  // Run importance decay
  try {
    const decayResult = await brainWrite('decayImportance');
    if (decayResult.decayed > 0 || decayResult.boosted > 0) {
      console.log(`[reflect] Importance decay: ${decayResult.decayed} decayed, ${decayResult.boosted} boosted`);
    }
  } catch (err) {
    console.error('[reflect] Importance decay failed:', err.message);
  }

  // Detect stale facts (knowledge with valid_to in past still marked active)
  try {
    const { detectStaleFacts } = require('../extraction/contradiction');
    const stale = detectStaleFacts(20);
    if (stale.length > 0) {
      console.log(`[reflect] Found ${stale.length} stale facts`);
      for (const fact of stale) {
        try {
          await brainWrite('updateKnowledgeStatus', fact.id, 'retracted');
        } catch (error) {
          failures.stale_retractions += 1;
          errorSink.report('reflect', 'stale-fact-retraction', error, { knowledge_id: fact.id });
        }
      }
      console.log(`[reflect] Stale fact summary: found=${stale.length} write_failures=${failures.stale_retractions}`);
    }
  } catch (err) {
    console.error('[reflect] Stale fact detection failed:', err.message);
  }

  // Update entity confidence based on knowledge references
  try {
    const { updateEntityConfidence } = require('../extraction/entity-normalizer');
    const ecResult = updateEntityConfidence();
    if (ecResult.updated > 0) {
      console.log(`[reflect] Updated confidence for ${ecResult.updated} entities`);
    }
  } catch (error) {
    errorSink.report('reflect', 'entity-confidence-phase', error);
  }

  // Check if we should generate daily summary
  let summaryGenerated = false;
  const currentHour = new Date().getHours();
  const today = new Date().toISOString().slice(0, 10);
  const existingSummary = brain.getDailySummary(today);

  if (opts.forceSummary || (currentHour >= 23 && !existingSummary)) {
    await generateDailySummary(fallbackReason
      ? { ...opts, generateFn: null, fallbackReason }
      : opts);
    summaryGenerated = true;
  }

  return { memoriesSinceLastReflect, pendingQuestions, summaryGenerated, failures };
}

module.exports = { runOnce, generateDailySummary };
