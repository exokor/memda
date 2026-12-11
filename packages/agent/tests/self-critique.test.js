'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');

const {
  shouldSelfCritique,
  buildCritiquePrompt,
  parseCritiqueResult,
  selectCriticModel,
  selfCritique,
} = require('../evaluation/self-critique');

function mockClientFactory(responses) {
  let callIndex = 0;
  return (providerType, config) => ({
    type: providerType,
    chat: async (opts) => {
      const resp = responses[callIndex++] || { content: '' };
      return {
        content: resp.content || '',
        model: resp.model || 'mock',
        provider: providerType,
        usage: { input: 100, output: 50 },
      };
    },
    listModels: async () => [],
  });
}

describe('self-critique', () => {
  describe('shouldSelfCritique', () => {
    it('returns false for fast tier', () => {
      assert.strictEqual(shouldSelfCritique('fast'), false);
    });

    it('returns true for balanced tier', () => {
      assert.strictEqual(shouldSelfCritique('balanced'), true);
    });

    it('returns true for quality tier', () => {
      assert.strictEqual(shouldSelfCritique('quality'), true);
    });
  });

  describe('buildCritiquePrompt', () => {
    it('returns string containing user message and worker response', () => {
      const prompt = buildCritiquePrompt('What is 2+2?', 'The answer is 4.');
      assert.ok(prompt.includes('What is 2+2?'));
      assert.ok(prompt.includes('The answer is 4.'));
      assert.ok(prompt.includes('factual errors'));
      assert.ok(prompt.includes('Original question:'));
      assert.ok(prompt.includes('Response to review:'));
    });
  });

  describe('parseCritiqueResult', () => {
    it('returns hasIssues false when text says "No issues found."', () => {
      const result = parseCritiqueResult('No issues found.');
      assert.deepStrictEqual(result, { hasIssues: false, issues: null });
    });

    it('returns hasIssues true for text with actual issues', () => {
      const text = 'The response has factual errors about the date.';
      const result = parseCritiqueResult(text);
      assert.strictEqual(result.hasIssues, true);
      assert.strictEqual(result.issues, text.trim());
    });

    it('returns hasIssues false when phrase appears case-insensitively within text', () => {
      const result = parseCritiqueResult('Overall good. No issues found here.');
      assert.deepStrictEqual(result, { hasIssues: false, issues: null });
    });
  });

  describe('selectCriticModel', () => {
    it('prefers a different provider when available', () => {
      const available = [
        { providerType: 'anthropic' },
        { providerType: 'openai' },
      ];
      const result = selectCriticModel('anthropic', available, 'balanced');
      assert.strictEqual(result.providerType, 'openai');
      assert.ok(result.model);
    });

    it('falls back to same provider when no other available', () => {
      const available = [{ providerType: 'anthropic' }];
      const result = selectCriticModel('anthropic', available, 'balanced');
      assert.strictEqual(result.providerType, 'anthropic');
      assert.ok(result.model);
    });
  });

  describe('selfCritique', () => {
    const baseOpts = {
      userMessage: 'What is Node.js?',
      workerResponse: 'Node.js is a runtime.',
      workerModel: 'claude-sonnet-4-6',
      workerProvider: 'anthropic',
      availableProviders: [{ providerType: 'anthropic' }, { providerType: 'openai' }],
      refinedAlready: false,
    };

    it('skips for fast tier', async () => {
      const result = await selfCritique({
        ...baseOpts,
        modelTier: 'fast',
        clientFactory: mockClientFactory([]),
      });
      assert.strictEqual(result.outcome, 'skipped');
      assert.strictEqual(result.refinedResponse, null);
      assert.strictEqual(result.latencyMs, 0);
      assert.strictEqual(result.issues, null);
    });

    it('returns no-issues when critic finds nothing wrong', async () => {
      const factory = mockClientFactory([
        { content: 'No issues found.' },
      ]);
      const result = await selfCritique({
        ...baseOpts,
        modelTier: 'balanced',
        clientFactory: factory,
      });
      assert.strictEqual(result.outcome, 'no-issues');
      assert.strictEqual(result.refinedResponse, null);
      assert.strictEqual(result.issues, null);
    });

    it('refines when critic finds issues and not already refined', async () => {
      const factory = mockClientFactory([
        { content: 'The response lacks detail about the event loop.' },
        { content: 'Node.js is a JavaScript runtime built on V8 with an event loop.' },
      ]);
      const result = await selfCritique({
        ...baseOpts,
        modelTier: 'balanced',
        refinedAlready: false,
        clientFactory: factory,
      });
      assert.strictEqual(result.outcome, 'refined');
      assert.strictEqual(result.refinedResponse, 'Node.js is a JavaScript runtime built on V8 with an event loop.');
      assert.ok(result.issues);
      assert.ok(result.latencyMs >= 0);
    });

    it('skips refinement when already refined', async () => {
      const factory = mockClientFactory([
        { content: 'The response lacks detail about the event loop.' },
      ]);
      const result = await selfCritique({
        ...baseOpts,
        modelTier: 'balanced',
        refinedAlready: true,
        clientFactory: factory,
      });
      assert.strictEqual(result.outcome, 'skipped-already-refined');
      assert.strictEqual(result.refinedResponse, null);
      assert.ok(result.issues);
    });
  });
});
