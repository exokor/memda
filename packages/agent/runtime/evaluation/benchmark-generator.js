'use strict';
const crypto = require('crypto');
const { brainWrite } = require('../../loops/brain-write');
const { loadCodingAgentCatalog } = require('./catalog-store');

// generateBenchmarks takes `brain` via a caller-supplied
// parameter (its own unit tests pass a lightweight mock) — route through
// brainWrite only when the caller's `brain` IS the real singleton.
const _realBrain = require('../../brain');
function _write(brain, method, ...args) {
  return brain === _realBrain ? brainWrite(method, ...args) : brain[method](...args);
}

/**
 * Classify a coding agent session into a task type based on prompt content
 * and tool call patterns.
 */
function classifyCodingType(session) {
  const prompt = (session.prompt || '').toLowerCase();

  if (/plan|design|architect/i.test(prompt)) return 'coding:planning';
  if (/debug|fix|bug|error|failing/i.test(prompt)) return 'coding:debugging';
  if (/refactor|extract|rename|reorganize/i.test(prompt)) return 'coding:refactoring';
  if (/review|assess|check/i.test(prompt)) return 'coding:review';
  if (/test|spec|coverage/i.test(prompt)) return 'coding:testing';
  return 'coding:generation';
}

function isReplayableBenchmarkPrompt(prompt) {
  const text = String(prompt || '').trim();
  if (text.length < 25) return false;

  // Session-mined prompts must be the user's task, not the assistant's first
  // progress narration. Assistant prose turns the benchmark into "continue the
  // previous assistant's work", which is not replayable from a fresh sandbox.
  if (/^(i('|’)ll|i will|i can|i('|’)m going to|let me|sure[, ]|happy to help|i('|’)ll help|i('|’)ll start)\b/i.test(text)) {
    return false;
  }

  if (/^\s*(go ahead|continue|proceed|do it|yes|yep|ok|okay|thanks|thank you)\b/i.test(text)) {
    return false;
  }

  return /\b(fix|implement|add|change|update|refactor|test|debug|make|write|delete|remove|harden|wire|bug|failing|error|regression|feature|endpoint|api|ui|server|component|code review|review.*code)\b/i.test(text);
}

/**
 * Convert a coding agent session object to a benchmark entry.
 * Returns null if the session would be a duplicate (id already in existingIds).
 */
function sessionToBenchmark(session, existingIds = new Set()) {
  if (!isReplayableBenchmarkPrompt(session.prompt)) return null;

  const id = `agent-session-${crypto.createHash('sha256').update(session.prompt || '').digest('hex').slice(0, 8)}`;
  if (existingIds.has(id)) return null; // dedup

  const type = classifyCodingType(session);
  const toolNames = (session.tool_calls || []).map(t => typeof t === 'string' ? t : t.name || '');

  // Infer expected traits from what the session actually did
  const traits = [];
  if (toolNames.some(t => /read_file|glob|grep/.test(t))) traits.push('reads before writing');
  if (toolNames.some(t => /edit_file/.test(t)) && !toolNames.some(t => t === 'write_file')) traits.push('uses edit over write');
  if (toolNames.some(t => /test|npm test/.test(t))) traits.push('runs tests after changes');
  if (toolNames.some(t => /update_todos/.test(t))) traits.push('plans before executing');
  if (traits.length === 0) traits.push('has code block');

  const difficulty = session.turns > 10 ? 'hard' : session.turns > 5 ? 'medium' : 'easy';

  return {
    id,
    prompt: session.prompt,
    taskType: 'coding-agent',
    difficulty,
    expectedTraits: traits,
    agentExpectations: {
      expectedToolCalls: [...new Set(toolNames)].slice(0, 10),
      maxTurns: Math.min((session.turns || 1) * 2, 50),
      expectedFileChanges: session.files_modified || [],
    },
    sourceSessionId: session.session_id,
    classifiedType: type,
    expectedDiff: session.git_diff || null,
    complexityIndicator: Array.isArray(session.files_modified) ? session.files_modified.length : 0,
  };
}

/**
 * Generate benchmarks from significant coding agent sessions stored in the brain DB.
 *
 * @param {object} brain - Brain module (must have getCodingSessions, markBenchmarkGenerated)
 * @param {object} opts - Options: minSignificance (default 0.5), limit (default 50)
 * @param {string} [opts.dataDir] - Test seam: private store data-directory root
 * @param {string} [opts.catalogPath] - Test seam: explicit private catalog file
 * @returns {Array} Array of newly generated benchmark objects
 */
async function generateBenchmarks(brain, { minSignificance = 0.5, limit = 50, dataDir, catalogPath } = {}) {
  // Get significant sessions not yet converted
  const sessions = brain.getCodingSessions({ minSignificance, limit });
  const unconverted = sessions.filter(s => !s.benchmark_generated);

  // De-duplicate against the MERGED catalog: reviewed public seeds plus this
  // machine's generated private additions. A typed private-store failure
  // propagates — reading an unreadable catalog as "no ids yet" would re-emit
  // cases that already exist.
  const existingIds = new Set(loadCodingAgentCatalog({ dataDir, catalogPath }).map((b) => b.id));

  const benchmarks = [];
  for (const session of unconverted) {
    const benchmark = sessionToBenchmark(session, existingIds);
    if (benchmark) {
      benchmarks.push(benchmark);
      existingIds.add(benchmark.id);
      await _write(brain, 'markBenchmarkGenerated', session.id);
    }
  }

  return benchmarks;
}

module.exports = { classifyCodingType, isReplayableBenchmarkPrompt, sessionToBenchmark, generateBenchmarks };
