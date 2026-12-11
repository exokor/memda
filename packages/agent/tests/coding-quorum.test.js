'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  buildCodingReviewPrompt,
  parseCodingReview,
  aggregateCodingReviews,
  selectCodingReviewers,
  runCodingQuorum,
  qualityFromCodingAggregate,
  recordCodingQuorumLearning,
} = require('../evaluation/coding-quorum');

describe('coding-quorum', () => {
  it('builds a coding-specific review prompt with context', () => {
    const prompt = buildCodingReviewPrompt({
      request: 'Fix blank tabs',
      taskIntent: 'Recreate tab when renderer is blank',
      changedFiles: ['src/tabs.js'],
      testOutput: 'pass',
      diff: '+ refresh()',
    });

    assert.ok(prompt.includes('Fix blank tabs'));
    assert.ok(prompt.includes('Recreate tab when renderer is blank'));
    assert.ok(prompt.includes('- src/tabs.js'));
    assert.ok(prompt.includes('+ refresh()'));
    assert.ok(prompt.includes('"verdict": "pass|revise|block"'));
  });

  it('parses structured review JSON from prose and normalizes fields', () => {
    const text = `Review result:
{
  "verdict": "revise",
  "severity": "major",
  "issues": [{"file": "src/app.js", "description": "missing retry"}],
  "requiredTests": ["tab switch regression"],
  "riskAreas": ["renderer lifecycle"],
  "confidence": 0.8,
  "scores": {"correctness": 3, "completeness": 4, "tests": 2, "maintainability": 5, "security": 5},
  "summary": "needs one fix"
}`;

    const review = parseCodingReview(text);

    assert.equal(review.verdict, 'revise');
    assert.equal(review.pass, false);
    assert.equal(review.severity, 'major');
    assert.deepEqual(review.requiredTests, ['tab switch regression']);
    assert.deepEqual(review.riskAreas, ['renderer lifecycle']);
    assert.equal(review.scores.correctness, 3);
    assert.equal(review.issues[0].file, 'src/app.js');
  });

  it('maps legacy pass/severity review objects into quorum verdicts', () => {
    const review = parseCodingReview({
      pass: false,
      severity: 'blocker',
      issues: ['security bug'],
      summary: 'blocked',
    });

    assert.equal(review.verdict, 'block');
    assert.equal(review.severity, 'blocker');
    assert.equal(review.issues[0].description, 'security bug');
  });

  it('aggregates blocker, revise, and pass outcomes deterministically', () => {
    const blocked = aggregateCodingReviews([
      { verdict: 'pass', severity: 'minor', confidence: 0.9, issues: [], scores: { correctness: 5 } },
      { verdict: 'block', severity: 'blocker', confidence: 0.7, issues: ['race condition'], scores: { correctness: 1 } },
    ]);
    assert.equal(blocked.verdict, 'block');
    assert.equal(blocked.pass, false);
    assert.equal(blocked.severity, 'blocker');

    const revise = aggregateCodingReviews([
      { verdict: 'pass', severity: 'minor', confidence: 0.9, issues: [], scores: { correctness: 5 } },
      { verdict: 'revise', severity: 'major', confidence: 0.8, issues: ['missing test'], scores: { correctness: 3 } },
    ]);
    assert.equal(revise.verdict, 'revise');
    assert.equal(revise.severity, 'major');

    const pass = aggregateCodingReviews([
      { verdict: 'pass', severity: 'minor', confidence: 0.9, issues: [], scores: { correctness: 5, tests: 4 } },
      { verdict: 'pass', severity: 'minor', confidence: 0.8, issues: [], scores: { correctness: 4, tests: 5 } },
    ]);
    assert.equal(pass.verdict, 'pass');
    assert.equal(pass.pass, true);
    assert.equal(pass.scores.correctness, 4.5);
    assert.equal(pass.agreement, 1);
  });

  it('selects different-provider reviewers before same-provider reviewers', () => {
    const selected = selectCodingReviewers({
      workerProvider: 'anthropic',
      quorumSize: 2,
      reviewers: [
        { providerType: 'anthropic', model: 'claude' },
        { providerType: 'openai', model: 'gpt' },
        { providerType: 'google', model: 'gemini' },
      ],
    });

    assert.deepEqual(selected.map(reviewer => reviewer.providerType), ['openai', 'google']);
  });

  it('runs reviewers and returns a gate decision with learning signals', async () => {
    const seen = [];
    const result = await runCodingQuorum({
      request: 'Fix blank tabs',
      taskIntent: 'render inactive tabs',
      diff: '+ code',
      workerProvider: 'anthropic',
      quorumSize: 2,
      reviewers: [
        { kind: 'model', providerType: 'openai', model: 'gpt-review' },
        { kind: 'model', providerType: 'google', model: 'gemini-review' },
      ],
    }, {
      runReview: async (prompt, opts) => {
        seen.push({ prompt, reviewer: opts.reviewer });
        return {
          verdict: 'pass',
          severity: 'minor',
          issues: [],
          confidence: 0.9,
          scores: { correctness: 5, completeness: 5, tests: 4, maintainability: 4, security: 5 },
          reviewer: opts.reviewer,
        };
      },
    });

    assert.equal(result.pass, true);
    assert.equal(result.verdict, 'pass');
    assert.equal(result.reviewers.length, 2);
    assert.equal(seen.length, 2);
    assert.ok(seen[0].prompt.includes('Fix blank tabs'));
    assert.equal(result.learningSignals.reviewerCount, 2);
    assert.equal(result.learningSignals.verdict, 'pass');
  });

  it('computes lower quality for revise and block quorum outcomes', () => {
    const pass = qualityFromCodingAggregate({
      verdict: 'pass',
      confidence: 0.9,
      scores: { correctness: 5, completeness: 5, tests: 4, maintainability: 4, security: 5 },
    });
    const revise = qualityFromCodingAggregate({
      verdict: 'revise',
      confidence: 0.7,
      scores: { correctness: 3, completeness: 3, tests: 2, maintainability: 4, security: 5 },
    });
    const block = qualityFromCodingAggregate({
      verdict: 'block',
      confidence: 0.7,
      scores: { correctness: 1, completeness: 2, tests: 1, maintainability: 3, security: 2 },
    });
    assert.ok(pass > revise);
    assert.ok(revise > block);
  });

  it('persists quorum learning signals for the builder runner', async () => {
    const inserted = [];
    const brain = {
      insertAgentRunnerEvaluation(row) {
        inserted.push(row);
        return 42;
      },
    };
    const result = await runCodingQuorum({
      request: 'Fix blank tabs',
      taskType: 'coding:debugging',
      builder: { runnerId: 'codex', providerType: 'openai', modelId: 'gpt-5.5' },
      changedFiles: ['src/tabs.js'],
      brain,
      reviewers: [{ providerType: 'google', model: 'gemini-review' }],
    }, {
      runReview: async () => ({
        verdict: 'revise',
        severity: 'major',
        issues: [{ severity: 'major', description: 'missing regression test' }],
        confidence: 0.75,
        scores: { correctness: 3, completeness: 3, tests: 2, maintainability: 4, security: 5 },
      }),
    });

    assert.equal(result.learningSignals.persistedEvaluationId, 42);
    assert.equal(result.learningSignals.builderRunnerId, 'codex');
    assert.equal(inserted.length, 1);
    assert.equal(inserted[0].runnerId, 'codex');
    assert.equal(inserted[0].taskType, 'coding:debugging');
    assert.equal(inserted[0].reviewVerdict, 'revise');
    assert.equal(inserted[0].filesChanged, 1);
  });

  it('recordCodingQuorumLearning is a no-op without a builder runner', () => {
    const id = recordCodingQuorumLearning({ aggregate: { verdict: 'pass', scores: {} } }, {}, {
      insertAgentRunnerEvaluation() {
        throw new Error('should not be called');
      },
    });
    assert.equal(id, null);
  });
});
