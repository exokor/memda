'use strict';

const { brainWrite } = require('../../loops/brain-write');

/**
 * Promotion detector — checks if shadow models are ready for promotion.
 * Creates brain tasks and briefing items when models meet criteria.
 */

const PROMOTION_CRITERIA = {
  minEvals: 50,
  minAvgScore: 0.75,
  minWinRate: 0.6,
  validTrends: ['improving', 'stable'],
  minDaysSinceAlert: 7,
};

/**
 * Format a promotion alert as markdown.
 */
function formatPromotionAlert(candidate) {
  const winRate = candidate.total_evals > 0
    ? (candidate.win_count / candidate.total_evals * 100).toFixed(1)
    : '0.0';
  return [
    `## Model Promotion: ${candidate.model}`,
    '',
    `**Task type:** ${candidate.task_type}`,
    `**Evaluations:** ${candidate.total_evals}`,
    `**Average score:** ${(candidate.avg_score * 100).toFixed(1)}%`,
    `**Win rate:** ${winRate}%`,
    `**Strong wins:** ${candidate.strong_win_count}`,
    `**Avg latency:** ${Math.round(candidate.avg_latency_ms || 0)}ms`,
    `**Trend:** ${candidate.trend}`,
    `**Current rollout:** ${((candidate.rollout_pct || 0) * 100).toFixed(0)}%`,
    '',
    '### Recommendation',
    buildRecommendation(candidate),
    '',
    '### Actions',
    '- **Approve**: Set as default model for this task type, start gradual rollout',
    '- **Trial**: Start at 10% rollout for 7 days',
    '- **Reject**: Suppress alerts for 30 days',
  ].join('\n');
}

/**
 * Build a recommendation based on candidate stats.
 */
function buildRecommendation(candidate) {
  const winRate = candidate.total_evals > 0
    ? candidate.win_count / candidate.total_evals
    : 0;

  if (candidate.avg_score >= 0.9 && winRate >= 0.8 && candidate.trend === 'improving') {
    return 'Strong candidate for full promotion. High quality and improving trend.';
  }
  if (candidate.avg_score >= 0.8 && winRate >= 0.7) {
    return 'Good candidate. Consider a 30% trial rollout to validate at scale.';
  }
  return 'Meets minimum criteria. Recommend starting with a 10% trial.';
}

/**
 * Check for models eligible for promotion.
 * @param {Object} brain - Brain module
 * @returns {{ candidates: Array, alertsCreated: number }}
 */
async function checkPromotions(brain) {
  const promotionCandidates = brain.getPromotionCandidates();
  let alertsCreated = 0;

  for (const candidate of promotionCandidates) {
    // Skip if already fully promoted
    if (candidate.rollout_pct >= 1.0) continue;

    // Skip if recently alerted
    if (candidate.last_promotion_alert) {
      const daysSince = (Date.now() - new Date(candidate.last_promotion_alert).getTime()) / 86400000;
      if (daysSince < PROMOTION_CRITERIA.minDaysSinceAlert) continue;
    }

    // This used to raise a `tasks` row plus a
    // `briefing_items` row — both tables are gone (migration 97). The de-dup stamp
    // written below (`promoterStampLastPromotionAlert`) is what carries the alert
    // forward; the Inbox is the surface that would show it.
    // Update last_promotion_alert timestamp
    try {
      await brainWrite('upsertModelTaskScore', candidate.model, candidate.task_type, {
        provider: candidate.provider,
        totalEvals: candidate.total_evals,
        avgScore: candidate.avg_score,
        winCount: candidate.win_count,
        strongWinCount: candidate.strong_win_count,
        avgLatencyMs: candidate.avg_latency_ms,
        score7d: candidate.score_7d,
        score30d: candidate.score_30d,
        trend: candidate.trend,
        lastEvalAt: candidate.last_eval_at,
      });
      // Set last_promotion_alert directly
      await brainWrite('promoterStampLastPromotionAlert', { model: candidate.model, taskType: candidate.task_type });
    } catch (err) {
      // REPORT: last_promotion_alert is the de-dup stamp — if it is not written, the next
      // promoter pass re-raises the same briefing for this model. Say so through the same sink
      // the briefing failure above uses, instead of leaving a silent duplicate-alert loop.
      console.error(`[promoter] Failed to stamp last_promotion_alert for ${candidate.model} (${candidate.task_type}) — the alert will repeat:`, err.message);
    }

    alertsCreated++;
  }

  return { candidates: promotionCandidates, alertsCreated };
}

const DEMOTION_CRITERIA = {
  maxScore7d: 0.5,
  minEvals: 30,
};

/**
 * Check for models that should be demoted based on declining performance.
 * Models with 7-day rolling avg < 0.5 and 30+ evals get flagged.
 *
 * @param {Object} brain - Brain module
 * @returns {{ demotions: Array, alertsCreated: number }}
 */
async function checkDemotions(brain) {
  const db = brain.getDb();
  let alertsCreated = 0;

  // Find models with poor recent performance
  const demotionCandidates = db.prepare(`
    SELECT model, task_type, provider, total_evals, avg_score,
      score_7d, score_30d, trend, rollout_pct, last_eval_at
    FROM model_task_scores
    WHERE score_7d IS NOT NULL
      AND score_7d < ?
      AND total_evals >= ?
  `).all(DEMOTION_CRITERIA.maxScore7d, DEMOTION_CRITERIA.minEvals);

  for (const candidate of demotionCandidates) {
    const dropPct = candidate.score_30d
      ? Math.round((1 - candidate.score_7d / candidate.score_30d) * 100 * 10) / 10
      : 0;

    // Create regression alert with demotion context
    const alertId = `demotion::${candidate.model}::${candidate.task_type}::${new Date().toISOString().slice(0, 10)}`;
    try {
      await brainWrite('evalInsertRegressionAlert', {
        id: alertId,
        benchmarkId: `demotion:${candidate.task_type}`,
        model: candidate.model,
        provider: candidate.provider || 'unknown',
        baselineAvg: candidate.score_30d || candidate.avg_score,
        currentScore: candidate.score_7d,
        dropPct,
      });
    } catch (err) {
      console.error(`[promoter] Failed to create demotion alert for ${candidate.model}:`, err.message);
      continue;
    }

    // The demotion used to also raise a `briefing_items`
    // row — that table is gone (migration 97). The regression alert written above is
    // the record; the Inbox is the surface that would show it.

    alertsCreated++;
  }

  return { demotions: demotionCandidates, alertsCreated };
}

module.exports = {
  checkPromotions,
  checkDemotions,
  formatPromotionAlert,
  buildRecommendation,
  PROMOTION_CRITERIA,
  DEMOTION_CRITERIA,
};
