// Tests for packages/agent/tools/env-service.js
// Inspired by OpenCode's Env service
// (https://github.com/anomalyco/opencode, packages/opencode/src/env/index.ts)
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { EnvService } = require('../tools/env-service');

describe('EnvService', () => {
  describe('get/set', () => {
    it('should get values from source', () => {
      const env = new EnvService({ FOO: 'bar', BAZ: 'qux' });
      assert.strictEqual(env.get('FOO'), 'bar');
      assert.strictEqual(env.get('BAZ'), 'qux');
    });

    it('should return undefined for missing keys', () => {
      const env = new EnvService({});
      assert.strictEqual(env.get('NOPE'), undefined);
    });

    it('should set overrides without modifying source', () => {
      const source = { FOO: 'original' };
      const env = new EnvService(source);
      env.set('FOO', 'overridden');
      assert.strictEqual(env.get('FOO'), 'overridden');
      assert.strictEqual(source.FOO, 'original');
    });

    it('should prefer overrides over source', () => {
      const env = new EnvService({ KEY: 'source' });
      env.set('KEY', 'override');
      assert.strictEqual(env.get('KEY'), 'override');
    });
  });

  describe('getAll', () => {
    it('should return all non-sensitive keys', () => {
      const env = new EnvService({ FOO: 'bar', BAZ: 'qux' });
      const all = env.getAll();
      assert.strictEqual(all.FOO, 'bar');
      assert.strictEqual(all.BAZ, 'qux');
    });

    it('should exclude sensitive keys', () => {
      const env = new EnvService({ ANTHROPIC_API_KEY: 'secret', FOO: 'bar' });
      const all = env.getAll();
      assert.strictEqual(all.ANTHROPIC_API_KEY, undefined);
      assert.strictEqual(all.FOO, 'bar');
    });

    it('should include overrides', () => {
      const env = new EnvService({ FOO: 'bar' });
      env.set('NEW_KEY', 'new_val');
      const all = env.getAll();
      assert.strictEqual(all.NEW_KEY, 'new_val');
    });
  });

  describe('sensitive keys', () => {
    it('should mark custom keys as sensitive', () => {
      const env = new EnvService({ MY_SECRET: 'hidden' });
      env.markSensitive('MY_SECRET');
      assert.strictEqual(env.isSensitive('MY_SECRET'), true);
      assert.strictEqual(env.getAll().MY_SECRET, undefined);
      // But get() still returns it (needed for actual use)
      assert.strictEqual(env.get('MY_SECRET'), 'hidden');
    });

    it('should have default sensitive keys', () => {
      const env = new EnvService({});
      assert.strictEqual(env.isSensitive('ANTHROPIC_API_KEY'), true);
      assert.strictEqual(env.isSensitive('OPENAI_API_KEY'), true);
      assert.strictEqual(env.isSensitive('GITHUB_TOKEN'), true);
      assert.strictEqual(env.isSensitive('RANDOM_KEY'), false);
    });
  });

  describe('scope', () => {
    it('should create a child that inherits parent values', () => {
      const parent = new EnvService({ FOO: 'bar', BAZ: 'qux' });
      const child = parent.scope({});
      assert.strictEqual(child.get('FOO'), 'bar');
      assert.strictEqual(child.get('BAZ'), 'qux');
    });

    it('should allow overrides in child scope', () => {
      const parent = new EnvService({ FOO: 'bar' });
      const child = parent.scope({ FOO: 'overridden', NEW: 'value' });
      assert.strictEqual(child.get('FOO'), 'overridden');
      assert.strictEqual(child.get('NEW'), 'value');
      // Parent unchanged
      assert.strictEqual(parent.get('FOO'), 'bar');
      assert.strictEqual(parent.get('NEW'), undefined);
    });

    it('should inherit sensitive key settings', () => {
      const parent = new EnvService({});
      parent.markSensitive('CUSTOM_SECRET');
      const child = parent.scope({});
      assert.strictEqual(child.isSensitive('CUSTOM_SECRET'), true);
    });

    it('should support nested scopes', () => {
      const root = new EnvService({ A: '1' });
      const child = root.scope({ B: '2' });
      const grandchild = child.scope({ C: '3' });

      assert.strictEqual(grandchild.get('A'), '1');
      assert.strictEqual(grandchild.get('B'), '2');
      assert.strictEqual(grandchild.get('C'), '3');
    });
  });

  describe('toProcessEnv', () => {
    it('should include sensitive keys (needed for spawn)', () => {
      const env = new EnvService({ ANTHROPIC_API_KEY: 'secret', FOO: 'bar' });
      const result = env.toProcessEnv();
      assert.strictEqual(result.ANTHROPIC_API_KEY, 'secret');
      assert.strictEqual(result.FOO, 'bar');
    });

    it('should merge parent + source + overrides', () => {
      const parent = new EnvService({ A: '1' });
      const child = parent.scope({ B: '2' });
      child.set('C', '3');
      const result = child.toProcessEnv();
      assert.strictEqual(result.A, '1');
      assert.strictEqual(result.B, '2');
      assert.strictEqual(result.C, '3');
    });
  });
});
