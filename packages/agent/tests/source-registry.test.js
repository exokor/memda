'use strict';
/**
 * Dispatch source registry.
 */
const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert');

let registry;

describe('source registry', () => {
  beforeEach(() => {
    delete require.cache[require.resolve('../dispatch/source-registry')];
    registry = require('../dispatch/source-registry');
  });

  it('bundles all expected sources', () => {
    const ids = registry.listSources().map(s => s.id);
    for (const expected of [
      'chat', 'webhook', 'manual_api', 'scheduled', 'boot',
      'restart_catchup', 'imessage', 'telegram',
      'coding-agent', // coding/capability-broker.js's tool-call dispatch
    ]) {
      assert.ok(ids.includes(expected), `missing source: ${expected}`);
    }
  });

  it('classifies the coding-agent source correctly', () => {
    assert.strictEqual(registry.getSource('coding-agent').kind, 'internal');
    assert.strictEqual(registry.tagDispatch('coding-agent'), 'coding-agent');
  });

  it('classifies channel sources correctly', () => {
    assert.strictEqual(registry.getSource('imessage').kind, 'channel');
    assert.strictEqual(registry.getSource('telegram').kind, 'channel');
  });

  it('classifies internal sources correctly', () => {
    assert.strictEqual(registry.getSource('chat').kind, 'internal');
    assert.strictEqual(registry.getSource('scheduled').kind, 'internal');
    assert.strictEqual(registry.getSource('boot').kind, 'internal');
    assert.strictEqual(registry.getSource('restart_catchup').kind, 'internal');
  });

  it('classifies external sources correctly', () => {
    assert.strictEqual(registry.getSource('webhook').kind, 'external');
    assert.strictEqual(registry.getSource('manual_api').kind, 'external');
  });

  it('listSources filters by kind', () => {
    const channels = registry.listSources({ kind: 'channel' });
    assert.strictEqual(channels.length, 2);
    assert.deepStrictEqual(
      channels.map(s => s.id).sort(),
      ['imessage', 'telegram'],
    );
  });

  it('register/deregister with prior restoration', () => {
    const dereg = registry.registerSource({
      id: 'test-source-foo',
      kind: 'external',
      label: 'Test source',
    });
    assert.ok(registry.getSource('test-source-foo'));
    dereg();
    assert.strictEqual(registry.getSource('test-source-foo'), null);
  });

  it('rejects invalid kind', () => {
    assert.throws(() => registry.registerSource({
      id: 'bad', kind: 'bogus-kind', label: 'x',
    }), /kind must be one of/);
  });

  it('rejects missing id', () => {
    assert.throws(() => registry.registerSource({ kind: 'internal', label: 'x' }));
    assert.throws(() => registry.registerSource({ id: '', kind: 'internal', label: 'x' }));
  });

  it('tagDispatch returns id when registered', () => {
    assert.strictEqual(registry.tagDispatch('chat'), 'chat');
    assert.strictEqual(registry.tagDispatch('webhook'), 'webhook');
  });

  it('tagDispatch returns "unknown" for unregistered', () => {
    assert.strictEqual(registry.tagDispatch('not-a-real-source'), 'unknown');
    assert.strictEqual(registry.tagDispatch(null), 'unknown');
    assert.strictEqual(registry.tagDispatch(''), 'unknown');
  });

  it('exposes default_collapse_policy_hint per source', () => {
    assert.strictEqual(registry.getSource('chat').default_collapse_policy_hint, 'main');
    assert.strictEqual(registry.getSource('webhook').default_collapse_policy_hint, 'per-source');
  });

  it('listSources is sorted by id', () => {
    const ids = registry.listSources().map(s => s.id);
    const sorted = [...ids].sort();
    assert.deepStrictEqual(ids, sorted);
  });
});
