'use strict';

/**
 * Difficulty / confidence model routing.
 *
 * A small local model is fast and good enough for seen/simple repeated workflows,
 * but has a real capability ceiling on hard/unseen work. Rather than pretend the
 * small model learned everything, route by difficulty:
 *   - simple/seen  → local model (cheap, fast, retrieval-grounded);
 *   - hard/unseen  → a stronger model (or cloud).
 *
 * Routing uses only cheap, pre-run signals (retrieval hit, prompt shape, file
 * count, explicit difficulty), and a runtime escalation check that promotes to
 * the strong model when the local model is provably failing (read-loops, no
 * decisive action, invalid tool calls) past a turn budget.
 *
 * Pure + provider-agnostic: callers pass a { local, strong } model map.
 */

const DIFFICULTY = Object.freeze({ SIMPLE: 'simple', HARD: 'hard' });

const MULTI_STEP_RE = /\b(refactor|migrate|migration|across|end[- ]?to[- ]?end|rewrite|redesign|architecture|all callers|every|multiple files|orchestrat|concurren|race condition|distributed)\b/i;
const HARD_PROMPT_CHARS = 1200;
const HARD_FILE_COUNT = 3;

function normalizeDifficultyHint(value) {
  const text = String(value || '').trim().toLowerCase();
  if (['easy', 'simple', 'trivial', 'low'].includes(text)) return DIFFICULTY.SIMPLE;
  if (['hard', 'complex', 'difficult', 'high', 'medium'].includes(text)) {
    // 'medium' leans hard for routing — better to use the strong model than to
    // fail on a small one.
    return text === 'medium' ? DIFFICULTY.HARD : DIFFICULTY.HARD;
  }
  return null;
}

/**
 * @returns {{ difficulty: string, score: number, reasons: string[] }}
 */
function assessDifficulty({ prompt = '', fileHints = [], retrievalHit = null, explicitDifficulty = null } = {}) {
  const reasons = [];

  const hint = normalizeDifficultyHint(explicitDifficulty);
  if (hint) {
    return { difficulty: hint, score: hint === DIFFICULTY.HARD ? 1 : 0, reasons: [`explicit difficulty: ${explicitDifficulty}`] };
  }

  let score = 0;
  const text = String(prompt || '');
  const files = Array.isArray(fileHints) ? fileHints.filter(Boolean) : [];

  if (retrievalHit === false) { score += 2; reasons.push('unseen: no retrieval/memory match'); }
  else if (retrievalHit === true) { score -= 1; reasons.push('seen: retrieval match available'); }

  if (text.length >= HARD_PROMPT_CHARS) { score += 1; reasons.push(`long prompt (${text.length} chars)`); }
  if (files.length >= HARD_FILE_COUNT) { score += 1; reasons.push(`multi-file (${files.length} hints)`); }
  if (MULTI_STEP_RE.test(text)) { score += 2; reasons.push('multi-step / cross-cutting keywords'); }

  const difficulty = score >= 2 ? DIFFICULTY.HARD : DIFFICULTY.SIMPLE;
  return { difficulty, score, reasons };
}

/** Pick a model spec for a difficulty; falls back to local when no strong model. */
function routeModel({ difficulty = DIFFICULTY.SIMPLE, models = {} } = {}) {
  const local = models.local || models.base || null;
  const strong = models.strong || models.large || null;
  if (difficulty === DIFFICULTY.HARD && strong) return strong;
  return local || strong || null;
}

/**
 * One-shot pre-run routing decision.
 * @returns {{ model: object|null, difficulty: string, score: number, reasons: string[] }}
 */
function decideRoute({ prompt = '', fileHints = [], retrievalHit = null, explicitDifficulty = null, models = {} } = {}) {
  const assessment = assessDifficulty({ prompt, fileHints, retrievalHit, explicitDifficulty });
  const model = routeModel({ difficulty: assessment.difficulty, models });
  const usedStrong = model && models.strong && model === models.strong;
  return {
    ...assessment,
    model,
    routedTo: usedStrong ? 'strong' : 'local',
  };
}

/**
 * Runtime confidence escalation: should we abandon the local model mid-run for
 * the strong one? Only past a turn budget, only when behavior is clearly failing,
 * and only when a strong model exists.
 * @returns {{ escalate: boolean, reason: string }}
 */
function shouldEscalate({ behavioral = {}, turn = 0, maxLocalTurns = 5, hasStrongModel = true } = {}) {
  if (!hasStrongModel) return { escalate: false, reason: 'no_strong_model' };
  if (turn < maxLocalTurns) return { escalate: false, reason: 'within_local_budget' };

  const readLoop = Number(behavioral.readLoopRate || 0);
  const decisive = Number(behavioral.decisiveActionRate || 0);
  const valid = behavioral.validToolCallRate == null ? 1 : Number(behavioral.validToolCallRate);

  const failing = [];
  if (readLoop >= 0.5) failing.push('read-loop');
  if (decisive <= 0.1) failing.push('no decisive action');
  if (valid <= 0.5) failing.push('invalid tool calls');

  if (failing.length) return { escalate: true, reason: `local model failing past budget: ${failing.join(', ')}` };
  return { escalate: false, reason: 'making_progress' };
}

module.exports = {
  DIFFICULTY,
  assessDifficulty,
  routeModel,
  decideRoute,
  shouldEscalate,
};
