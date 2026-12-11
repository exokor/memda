'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');

// Will be required after implementation exists
const {
  parseEvaluatorResponse,
  computeWeightedScore,
  selectEvaluators,
  buildEvaluationPrompt,
  runQuorum,
} = require('../evaluation/quorum-evaluator');

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

function mockClientFactory(responseMap) {
  return (providerType, config) => ({
    type: providerType,
    chat: async (opts) => {
      const key = providerType;
      const resp = typeof responseMap[key] === 'function' ? responseMap[key](opts) : responseMap[key];
      return {
        content: resp?.content || '',
        model: resp?.model || 'mock',
        provider: providerType,
        usage: { input: 100, output: 50 },
        stopReason: 'end_turn',
      };
    },
    listModels: async () => [],
  });
}

const GOOD_EVAL_JSON = JSON.stringify({
  correctness: 5,
  completeness: 4,
  relevance: 5,
  clarity: 4,
  issues: '',
  verdict: 'accept',
});

const REFINE_EVAL_JSON = JSON.stringify({
  correctness: 3,
  completeness: 2,
  relevance: 4,
  clarity: 3,
  issues: 'incomplete answer',
  verdict: 'refine',
});

// ---------------------------------------------------------------------------
// parseEvaluatorResponse
// ---------------------------------------------------------------------------

describe('parseEvaluatorResponse', () => {
  it('parses clean JSON string', () => {
    const result = parseEvaluatorResponse(GOOD_EVAL_JSON);
    assert.strictEqual(result.correctness, 5);
    assert.strictEqual(result.completeness, 4);
    assert.strictEqual(result.relevance, 5);
    assert.strictEqual(result.clarity, 4);
    assert.strictEqual(result.verdict, 'accept');
  });

  it('parses JSON inside markdown fences', () => {
    const text = '```json\n' + GOOD_EVAL_JSON + '\n```';
    const result = parseEvaluatorResponse(text);
    assert.strictEqual(result.correctness, 5);
    assert.strictEqual(result.verdict, 'accept');
  });

  it('extracts JSON from text with preamble', () => {
    const text = 'Here is my evaluation:\n' + GOOD_EVAL_JSON + '\nHope that helps!';
    const result = parseEvaluatorResponse(text);
    assert.strictEqual(result.correctness, 5);
    assert.strictEqual(result.verdict, 'accept');
  });

  it('returns null for completely invalid text', () => {
    const result = parseEvaluatorResponse('I cannot evaluate this response in any structured way.');
    assert.strictEqual(result, null);
  });

  it('returns null when required fields missing', () => {
    const result = parseEvaluatorResponse(JSON.stringify({ correctness: 5, verdict: 'accept' }));
    assert.strictEqual(result, null);
  });
});

// ---------------------------------------------------------------------------
// computeWeightedScore
// ---------------------------------------------------------------------------

describe('computeWeightedScore', () => {
  it('computes correct weighted sum', () => {
    const score = computeWeightedScore({
      correctness: 5,
      completeness: 4,
      relevance: 5,
      clarity: 4,
    });
    // 5*0.4 + 4*0.3 + 5*0.15 + 4*0.15 = 2.0 + 1.2 + 0.75 + 0.6 = 4.55
    assert.strictEqual(score, 4.55);
  });
});

// ---------------------------------------------------------------------------
// selectEvaluators
// ---------------------------------------------------------------------------

describe('selectEvaluators', () => {
  const candidates = [
    { registryId: 'a', providerType: 'anthropic', modelId: 'claude' },
    { registryId: 'b', providerType: 'openai', modelId: 'gpt-4' },
    { registryId: 'c', providerType: 'google', modelId: 'gemini' },
    { registryId: 'd', providerType: 'anthropic', modelId: 'claude-haiku' },
  ];

  it('picks from different providers than worker', () => {
    const result = selectEvaluators('anthropic', candidates, 2);
    assert.strictEqual(result.length, 2);
    for (const r of result) {
      assert.notStrictEqual(r.providerType, 'anthropic');
    }
  });

  it('falls back to same provider when no others available', () => {
    const sameCandidates = [
      { registryId: 'a', providerType: 'anthropic', modelId: 'claude' },
      { registryId: 'b', providerType: 'anthropic', modelId: 'haiku' },
    ];
    const result = selectEvaluators('anthropic', sameCandidates, 2);
    assert.strictEqual(result.length, 2);
  });
});

// ---------------------------------------------------------------------------
// buildEvaluationPrompt
// ---------------------------------------------------------------------------

describe('buildEvaluationPrompt', () => {
  it('includes user message and worker response', () => {
    const prompt = buildEvaluationPrompt('What is 2+2?', 'The answer is 4.');
    assert.ok(prompt.includes('What is 2+2?'));
    assert.ok(prompt.includes('The answer is 4.'));
    assert.ok(prompt.includes('Correctness'));
    assert.ok(prompt.includes('Completeness'));
    assert.ok(prompt.includes('Relevance'));
    assert.ok(prompt.includes('Clarity'));
  });
});

// ---------------------------------------------------------------------------
// runQuorum — new evaluation flow
// ---------------------------------------------------------------------------

describe('runQuorum (new evaluation flow)', () => {
  it('returns structured scores and verdict when workerResponse provided', async () => {
    const factory = mockClientFactory({
      openai: { content: GOOD_EVAL_JSON, model: 'gpt-4' },
      google: { content: GOOD_EVAL_JSON, model: 'gemini' },
    });

    const result = await runQuorum(
      {
        userMessage: 'What is 2+2?',
        workerResponse: 'The answer is 4.',
        workerModel: 'claude-3',
        workerProvider: 'anthropic',
        quorumSize: 2,
        candidates: [
          { registryId: 'a', providerType: 'openai', modelId: 'gpt-4', apiKey: 'k1' },
          { registryId: 'b', providerType: 'google', modelId: 'gemini', apiKey: 'k2' },
          { registryId: 'c', providerType: 'anthropic', modelId: 'claude-3', apiKey: 'k3' },
        ],
        taskType: 'chat',
      },
      { clientFactory: factory }
    );

    assert.strictEqual(result.verdict, 'accept');
    assert.ok(result.scores);
    assert.strictEqual(result.scores.correctness, 5);
    assert.strictEqual(result.parseFailures, 0);
    assert.strictEqual(result.lowConfidence, false);
    assert.ok(result.quorumId);
  });

  it('handles evaluator parse failure gracefully', async () => {
    const factory = mockClientFactory({
      openai: { content: 'I cannot parse this', model: 'gpt-4' },
      google: { content: 'Also garbage', model: 'gemini' },
    });

    const result = await runQuorum(
      {
        userMessage: 'What is 2+2?',
        workerResponse: 'The answer is 4.',
        workerModel: 'claude-3',
        workerProvider: 'anthropic',
        quorumSize: 2,
        candidates: [
          { registryId: 'a', providerType: 'openai', modelId: 'gpt-4', apiKey: 'k1' },
          { registryId: 'b', providerType: 'google', modelId: 'gemini', apiKey: 'k2' },
        ],
        taskType: 'chat',
      },
      { clientFactory: factory }
    );

    assert.strictEqual(result.verdict, 'fallback');
    assert.strictEqual(result.parseFailures, 2);
    assert.strictEqual(result.scores, null);
  });

  it('respects refinedAlready flag (no double refine)', async () => {
    const factory = mockClientFactory({
      openai: { content: REFINE_EVAL_JSON, model: 'gpt-4' },
      google: { content: REFINE_EVAL_JSON, model: 'gemini' },
    });

    const result = await runQuorum(
      {
        userMessage: 'What is 2+2?',
        workerResponse: 'Maybe 4?',
        workerModel: 'claude-3',
        workerProvider: 'anthropic',
        quorumSize: 2,
        candidates: [
          { registryId: 'a', providerType: 'openai', modelId: 'gpt-4', apiKey: 'k1' },
          { registryId: 'b', providerType: 'google', modelId: 'gemini', apiKey: 'k2' },
        ],
        taskType: 'chat',
        refinedAlready: true,
      },
      { clientFactory: factory }
    );

    assert.strictEqual(result.verdict, 'accept-with-note');
    assert.strictEqual(result.refinedResponse, null);
  });
});

// ---------------------------------------------------------------------------
// runQuorum — backward compat flow
// ---------------------------------------------------------------------------

describe('runQuorum (backward compat)', () => {
  it('works without workerResponse (legacy flow)', async () => {
    const factory = mockClientFactory({
      openai: { content: 'Response from GPT', model: 'gpt-4' },
      google: { content: 'Response from Gemini', model: 'gemini' },
    });

    const result = await runQuorum(
      {
        prompt: 'What is 2+2?',
        quorumSize: 2,
        candidates: [
          { registryId: 'a', providerType: 'openai', modelId: 'gpt-4', apiKey: 'k1' },
          { registryId: 'b', providerType: 'google', modelId: 'gemini', apiKey: 'k2' },
        ],
        taskType: 'chat',
      },
      { clientFactory: factory }
    );

    assert.ok(result.responses);
    assert.ok(result.consensus);
    assert.ok(result.winner);
    assert.ok(result.quorumId);
  });
});
