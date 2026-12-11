'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  applyQuorumRiskScore,
  scoreAgentRunner,
  selectBestAgentRunner,
  selectBestAgentRunners,
} = require('../evaluation/agent-router');

test('scoreAgentRunner rewards quality and pass rate while penalizing latency', () => {
  const strong = scoreAgentRunner({
    total_runs: 40,
    avg_quality: 0.9,
    pass_rate: 0.95,
    avg_latency_ms: 30000,
    avg_retries: 0,
  });
  const weak = scoreAgentRunner({
    total_runs: 40,
    avg_quality: 0.55,
    pass_rate: 0.4,
    avg_latency_ms: 300000,
    avg_retries: 2,
  });

  assert.ok(strong > weak);
  assert.ok(strong <= 1);
  assert.ok(weak >= 0);
});

test('selectBestAgentRunner uses persisted task scorecards', () => {
  const calls = [];
  const brain = {
    getAgentRunnerScorecard(runnerId, taskType, days) {
      calls.push({ runnerId, taskType, days });
      if (runnerId === 'codex') {
        return { total_runs: 10, avg_quality: 0.9, pass_rate: 0.9, avg_latency_ms: 60000, avg_retries: 0 };
      }
      return { total_runs: 10, avg_quality: 0.6, pass_rate: 0.6, avg_latency_ms: 50000, avg_retries: 0 };
    },
  };

  const selected = selectBestAgentRunner('coding:debugging', [
    { id: 'claude-code', providerType: 'anthropic' },
    { id: 'codex', providerType: 'openai' },
  ], brain, { days: 14 });

  assert.equal(selected.runnerId, 'codex');
  assert.equal(selected.providerType, 'openai');
  assert.equal(calls[0].taskType, 'coding:debugging');
  assert.equal(calls[0].days, 14);
});

test('selectBestAgentRunners returns stable prior order when candidates are cold', () => {
  const selected = selectBestAgentRunners('coding:subtask', [
    { id: 'claude-code', providerType: 'anthropic', priorQuality: 0.6 },
    { id: 'gemini', providerType: 'google', priorQuality: 0.6 },
  ], null, { count: 2 });

  assert.deepEqual(selected.map(runner => runner.runnerId), ['claude-code', 'gemini']);
});

test('scoreAgentRunner treats null aggregate fields as missing data', () => {
  const score = scoreAgentRunner({
    total_runs: 0,
    avg_quality: null,
    pass_rate: null,
    avg_latency_ms: null,
    avg_retries: null,
  }, {
    priorQuality: 0.7,
    priorPassRate: 0.8,
    priorLatencyMs: 60000,
  });

  assert.ok(score > 0.55);
});

test('applyQuorumRiskScore penalizes low review pass rate and rewards stable pass rate', () => {
  assert.ok(applyQuorumRiskScore(0.7, { review_pass_rate: 0.2 }) < 0.7);
  assert.ok(applyQuorumRiskScore(0.7, { review_pass_rate: 0.95 }) > 0.7);
  assert.equal(applyQuorumRiskScore(0.7, {}), 0.7);
});

test('selectBestAgentRunner lets quorum scorecard demote review-blocked runners', () => {
  const brain = {
    getAgentRunnerScorecard(runnerId) {
      if (runnerId === 'codex') {
        return { total_runs: 10, avg_quality: 0.9, pass_rate: 0.2, review_pass_rate: 0.2, avg_latency_ms: 30000, avg_retries: 0 };
      }
      return { total_runs: 10, avg_quality: 0.72, pass_rate: 0.9, review_pass_rate: 0.9, avg_latency_ms: 30000, avg_retries: 0 };
    },
  };
  const selected = selectBestAgentRunner('coding:debugging', [
    { id: 'codex', providerType: 'openai' },
    { id: 'gemini', providerType: 'google' },
  ], brain);

  assert.equal(selected.runnerId, 'gemini');
});
