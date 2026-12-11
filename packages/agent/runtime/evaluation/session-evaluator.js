'use strict';

const { computeAgentScore } = require('./agent-scorer');

/**
 * Evaluate a completed coding session.
 * Called after the agent loop finishes to score the session.
 *
 * @param {object} sessionData - From the agent loop
 * @param {string} sessionData.sessionId
 * @param {string} sessionData.prompt - Original user request
 * @param {Array} sessionData.toolCalls - Tool calls made
 * @param {number} sessionData.turns - Total turns used
 * @param {Array} sessionData.filesModified - Files changed
 * @param {boolean} sessionData.success - Whether task completed
 * @param {string} sessionData.output - Final output text
 * @param {boolean} [sessionData.testsPassed] - Test results
 * @param {number} [sessionData.consecutiveErrors] - Error count
 * @param {object} options
 * @param {object} options.brain - Brain instance for storage
 * @param {string} [options.model] - Model used
 * @returns {object} Evaluation result with scores
 */
async function evaluateSession(sessionData, options = {}) {
  const { brain, model } = options;

  const toolCallNames = (sessionData.toolCalls || []).map(t =>
    typeof t === 'string' ? t : t.name || ''
  ).filter(Boolean);

  // Compute multi-dimensional score
  const score = computeAgentScore({
    actualToolCalls: toolCallNames,
    testsPassed: sessionData.testsPassed ?? null,
    success: sessionData.success || false,
    output: sessionData.output || '',
    actualFiles: sessionData.filesModified || [],
    actualTurns: sessionData.turns || 0,
    maxTurns: 50,
    consecutiveErrors: sessionData.consecutiveErrors || 0,
  });

  // Classify the session type
  const classifiedType = classifySessionType(sessionData.prompt, toolCallNames);

  // Build evaluation result
  const evaluation = {
    sessionId: sessionData.sessionId,
    prompt: sessionData.prompt,
    model: model || 'unknown',
    classifiedType,
    score,
    toolCallCount: toolCallNames.length,
    uniqueToolCount: new Set(toolCallNames).size,
    turns: sessionData.turns || 0,
    filesModified: sessionData.filesModified || [],
    success: sessionData.success || false,
    testsPassed: sessionData.testsPassed ?? null,
    timestamp: new Date().toISOString(),
  };

  // Store in brain if available
  if (brain) {
    try {
      // Store as coding agent session
      if (typeof brain.insertCodingSession === 'function') {
        brain.insertCodingSession({
          id: sessionData.sessionId,
          session_id: sessionData.sessionId,
          prompt: sessionData.prompt || '',
          tool_calls: JSON.stringify(toolCallNames),
          turns: sessionData.turns || 0,
          files_modified: JSON.stringify(sessionData.filesModified || []),
          git_committed: sessionData.gitCommitted ? 1 : 0,
          git_diff: sessionData.gitDiff || null,
          significance_score: score.composite,
          classified_type: classifiedType,
        });
      }

      // Also record model evaluation for the learner
      if (typeof brain.insertModelEvaluation === 'function') {
        brain.insertModelEvaluation({
          modelRegistryId: model || 'coding-orchestrator',
          taskType: classifiedType,
          qualityScore: score.composite,
          latencyMs: sessionData.latencyMs || null,
          inputTokens: sessionData.inputTokens || null,
          outputTokens: sessionData.outputTokens || null,
          wasSelected: true,
        });
      }
    } catch (err) {
      console.warn('[session-evaluator] Storage failed:', err.message);
    }
  }

  // Generate learning insights
  const insights = generateInsights(evaluation);

  return { evaluation, insights };
}

/**
 * Classify session type from prompt and tool usage.
 */
function classifySessionType(prompt, toolCalls) {
  const p = (prompt || '').toLowerCase();

  if (/plan|design|architect/i.test(p)) return 'coding:planning';
  if (/debug|fix|bug|error|failing/i.test(p)) return 'coding:debugging';
  if (/refactor|extract|rename|reorganize|clean/i.test(p)) return 'coding:refactoring';
  if (/test|spec|coverage/i.test(p)) return 'coding:testing';
  if (/review|assess|check|audit/i.test(p)) return 'coding:review';

  // Classify by dominant tool usage
  const genTools = toolCalls.filter(t => /write_file|edit_file|apply_patch/.test(t));
  const readTools = toolCalls.filter(t => /read_file|glob|grep/.test(t));

  if (genTools.length === 0 && readTools.length > 3) return 'coding:exploration';
  return 'coding:generation';
}

/**
 * Generate learning insights from evaluation results.
 * These can be stored as brain memories for future reference.
 */
function generateInsights(evaluation) {
  const insights = [];
  const { score, classifiedType, model, turns } = evaluation;

  if (score.composite >= 0.8) {
    insights.push({
      type: 'positive',
      content: `Model ${model} performed well on ${classifiedType} (score ${score.composite.toFixed(2)}, ${turns} turns)`,
    });
  }

  if (score.dimensions.toolEfficiency < 0.5) {
    insights.push({
      type: 'improvement',
      content: `Tool efficiency was low (${score.dimensions.toolEfficiency.toFixed(2)}) for ${classifiedType} - consider tool selection optimization`,
    });
  }

  if (score.dimensions.turnEconomy < 0.3) {
    insights.push({
      type: 'improvement',
      content: `Turn economy was poor (${turns} turns) for ${classifiedType} - task may need better planning phase`,
    });
  }

  if (score.dimensions.errorHandling < 0.5) {
    insights.push({
      type: 'warning',
      content: `Error handling issues detected in ${classifiedType} session - possible doom loop or repeated failures`,
    });
  }

  return insights;
}

/**
 * Store learning insights as brain memories.
 */
async function storeInsights(brain, insights) {
  if (!brain || !insights || insights.length === 0) return;
  if (typeof brain.addMemory !== 'function') return;

  for (const insight of insights) {
    try {
      brain.addMemory({
        source: 'coding-agent-eval',
        type: 'learning',
        content: insight.content,
        importance: insight.type === 'warning' ? 0.8 : 0.5,
      });
    } catch { /* expected: storeInsights walks a list of independent learning memories — one
      brain.addMemory rejecting (write-locked DB, an insight whose content exceeds the column
      limit) must not stop the remaining insights in the loop from being stored. The caller gets
      no return value from this function, so the surviving evidence is the memories that did
      land. */ }
  }
}

module.exports = {
  evaluateSession,
  classifySessionType,
  generateInsights,
  storeInsights,
};
