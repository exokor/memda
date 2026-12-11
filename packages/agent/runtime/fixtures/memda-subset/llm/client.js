'use strict';

/**
 * Mock LLM client that returns canned responses.
 * No external dependencies.
 */

const CANNED_RESPONSES = {
  'default': 'function hello() { return "Hello, world!"; }',
  'code': `
const process = require('node:process');

/**
 * Process items with error handling.
 */
async function processItems(items) {
  const results = [];
  try {
    for (const item of items) {
      if (!item || typeof item !== 'object') {
        throw new Error('Invalid item');
      }
      results.push({ ...item, processed: true });
    }
  } catch (err) {
    console.error('Processing failed:', err.message);
    return [];
  }
  return results;
}

module.exports = { processItems };
`,
  'chat': 'Here is a brief explanation with an example:\n\nif (condition) { /* do something */ } else { /* fallback */ }',
  'test': `
const assert = require('node:assert');

function test(name, fn) {
  try {
    fn();
    console.log('PASS:', name);
  } catch (e) {
    console.error('FAIL:', name, e.message);
  }
}

test('add', () => {
  assert.strictEqual(1 + 1, 2);
});
`,
};

class MockLLMClient {
  /**
   * @param {object} [options]
   * @param {string} [options.provider] - provider name
   * @param {string} [options.model] - model name
   * @param {object} [options.customResponses] - override canned responses
   */
  constructor(options = {}) {
    this.provider = options.provider || 'mock';
    this.model = options.model || 'mock-v1';
    this.responses = { ...CANNED_RESPONSES, ...(options.customResponses || {}) };
    this.callLog = [];
  }

  /**
   * Generate a response for a prompt.
   * Selects a canned response based on keyword matching.
   * @param {string} prompt
   * @returns {Promise<string>}
   */
  async generate(prompt) {
    this.callLog.push({ prompt, timestamp: Date.now() });

    const lower = prompt.toLowerCase();
    if (lower.includes('test') || lower.includes('assert')) return this.responses.test;
    if (lower.includes('function') || lower.includes('write') || lower.includes('create')) return this.responses.code;
    if (lower.includes('explain') || lower.includes('describe')) return this.responses.chat;

    return this.responses.default;
  }

  /**
   * Get the number of calls made.
   */
  get callCount() {
    return this.callLog.length;
  }

  /**
   * Reset call log.
   */
  reset() {
    this.callLog = [];
  }
}

module.exports = { MockLLMClient, CANNED_RESPONSES };
