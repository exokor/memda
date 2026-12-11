const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { assessComplexity } = require('../../evaluation/complexity.js');

describe('assessComplexity', () => {

  // --- Simple tier ---

  it('simple: greeting "Hello, how are you?" -> tier simple, quorumSize 1', () => {
    const result = assessComplexity({ content: 'Hello, how are you?' });
    assert.equal(result.tier, 'simple');
    assert.equal(result.quorumSize, 1);
    assert.equal(typeof result.reasoning, 'string');
  });

  it('simple: factual lookup "What is TypeScript?" -> tier simple, quorumSize 1', () => {
    const result = assessComplexity({ content: 'What is TypeScript?' });
    assert.equal(result.tier, 'simple');
    assert.equal(result.quorumSize, 1);
  });

  // --- Moderate tier ---

  it('moderate: code generation "Write a function that sorts an array using quicksort" -> tier moderate, quorumSize 2', () => {
    const result = assessComplexity({ content: 'Write a function that sorts an array using quicksort' });
    assert.equal(result.tier, 'moderate');
    assert.equal(result.quorumSize, 2);
  });

  it('moderate: how-to question "How do I set up a WebSocket server in Node.js?" -> tier moderate, quorumSize 2', () => {
    const result = assessComplexity({ content: 'How do I set up a WebSocket server in Node.js?' });
    assert.equal(result.tier, 'moderate');
    assert.equal(result.quorumSize, 2);
  });

  // --- Complex tier ---

  it('complex: long prompt with code blocks and "refactor" keyword -> tier complex, quorumSize 3', () => {
    const codeBlock = '```\nfunction foo() {\n  return bar;\n}\n```';
    // Build a prompt > 1000 chars with code and "refactor"
    const padding = 'Please refactor the following legacy module. ' + 'x'.repeat(1000);
    const content = padding + '\n' + codeBlock;
    assert.ok(content.length > 1000, 'test content should exceed 1000 chars');

    const result = assessComplexity({ content });
    assert.equal(result.tier, 'complex');
    assert.equal(result.quorumSize, 3);
  });

  it('complex: "Compare the tradeoffs between PostgreSQL and MongoDB for this use case..." -> tier complex, quorumSize 3', () => {
    const result = assessComplexity({
      content: 'Compare the tradeoffs between PostgreSQL and MongoDB for this use case. We need to handle high write throughput with eventual consistency, but also need some relational queries for reporting.'
    });
    assert.equal(result.tier, 'complex');
    assert.equal(result.quorumSize, 3);
  });

  // --- Critical tier ---

  it('critical: "Deploy this to production database and run the migration" -> tier critical, quorumSize 5', () => {
    const result = assessComplexity({
      content: 'Deploy this to production database and run the migration'
    });
    assert.equal(result.tier, 'critical');
    assert.equal(result.quorumSize, 5);
  });

  it('critical: "Update the authentication credentials for the payment service" -> tier critical, quorumSize 5', () => {
    const result = assessComplexity({
      content: 'Update the authentication credentials for the payment service'
    });
    assert.equal(result.tier, 'critical');
    assert.equal(result.quorumSize, 5);
  });

  // --- Type hint override ---

  it('type hint: task.type "coding" bumps simple to at least moderate', () => {
    const result = assessComplexity({ content: 'Hello', type: 'coding' });
    assert.ok(['moderate', 'complex', 'critical'].includes(result.tier),
      `Expected at least moderate, got ${result.tier}`);
    assert.ok(result.quorumSize >= 2, `Expected quorumSize >= 2, got ${result.quorumSize}`);
  });

  // --- Signals ---

  it('signals: hasCode, hasQuestion, charCount are computed correctly', () => {
    const content = 'How do I fix this?\n```\nconsole.log("hello");\n```';
    const result = assessComplexity({ content });
    const { signals } = result;

    assert.equal(signals.charCount, content.length);
    assert.equal(signals.hasCode, true);
    assert.equal(signals.hasQuestion, true);
    assert.equal(typeof signals.wordCount, 'number');
    assert.ok(signals.wordCount > 0);
    assert.equal(typeof signals.isAmbiguous, 'boolean');
    assert.ok(Array.isArray(signals.domainKeywords));
    assert.equal(typeof signals.estimatedSteps, 'number');
  });
});
