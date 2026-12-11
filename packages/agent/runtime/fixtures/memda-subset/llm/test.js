'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { MockLLMClient } = require('./client');
const { getProvider, listProviders, registerProvider, allModels } = require('./providers');

describe('MockLLMClient', () => {
  it('should return code response for code prompts', async () => {
    const client = new MockLLMClient();
    const resp = await client.generate('Write a function to sort an array');
    assert.ok(resp.includes('function') || resp.includes('const'));
    assert.equal(client.callCount, 1);
  });

  it('should return chat response for explanation prompts', async () => {
    const client = new MockLLMClient();
    const resp = await client.generate('Explain how closures work');
    assert.ok(resp.includes('explanation') || resp.includes('example'));
  });

  it('should support custom responses', async () => {
    const client = new MockLLMClient({
      customResponses: { default: 'custom output' },
    });
    const resp = await client.generate('something random');
    assert.equal(resp, 'custom output');
  });

  it('should track call log and allow reset', async () => {
    const client = new MockLLMClient();
    await client.generate('prompt 1');
    await client.generate('prompt 2');
    assert.equal(client.callCount, 2);
    client.reset();
    assert.equal(client.callCount, 0);
  });
});

describe('providers', () => {
  it('should list built-in providers', () => {
    const providers = listProviders();
    assert.ok(providers.includes('anthropic'));
    assert.ok(providers.includes('ollama'));
  });

  it('should get provider by name', () => {
    const prov = getProvider('anthropic');
    assert.ok(prov);
    assert.equal(prov.name, 'anthropic');
    assert.ok(prov.models.length > 0);
  });

  it('should return null for unknown provider', () => {
    assert.equal(getProvider('nonexistent'), null);
  });

  it('should register a new provider', () => {
    registerProvider('test-prov', { models: ['t1'], defaultModel: 't1', endpoint: 'http://test' });
    const prov = getProvider('test-prov');
    assert.ok(prov);
    assert.deepEqual(prov.models, ['t1']);
  });

  it('should list all models across providers', () => {
    const models = allModels();
    assert.ok(models.length >= 4);
    assert.ok(models.some(m => m.provider === 'anthropic'));
  });
});
