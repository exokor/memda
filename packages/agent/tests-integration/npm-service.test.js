// Tests for packages/agent/tools/npm-service.js
// Inspired by OpenCode's Npm service
// (https://github.com/anomalyco/opencode, packages/opencode/src/npm/index.ts)
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { NpmService } = require('../tools/npm-service');

// Mock fetch for registry tests
function mockFetch(responses) {
  return async (url) => {
    const key = Object.keys(responses).find(k => url.includes(k));
    if (key) {
      const resp = responses[key];
      return {
        ok: resp.ok !== false,
        status: resp.status || 200,
        json: async () => resp.data,
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
}

describe('NpmService', () => {
  describe('resolveVersion', () => {
    it('should resolve latest version from registry', async () => {
      const svc = new NpmService({
        fetcher: mockFetch({
          'lodash': {
            data: {
              name: 'lodash',
              description: 'Lodash modular utilities',
              'dist-tags': { latest: '4.17.21' },
            },
          },
        }),
      });

      const result = await svc.resolveVersion('lodash');
      assert.strictEqual(result.name, 'lodash');
      assert.strictEqual(result.version, '4.17.21');
      assert.strictEqual(result.description, 'Lodash modular utilities');
    });

    it('should cache results', async () => {
      let fetchCount = 0;
      const svc = new NpmService({
        fetcher: async () => {
          fetchCount++;
          return {
            ok: true,
            status: 200,
            json: async () => ({ name: 'x', 'dist-tags': { latest: '1.0.0' } }),
          };
        },
      });

      await svc.resolveVersion('x');
      await svc.resolveVersion('x');
      assert.strictEqual(fetchCount, 1, 'should only fetch once due to cache');
    });

    it('should return null for 404', async () => {
      const svc = new NpmService({
        fetcher: mockFetch({ 'nonexistent': { ok: false, status: 404 } }),
      });
      const result = await svc.resolveVersion('nonexistent');
      assert.strictEqual(result, null);
    });

    it('should return cached data on fetch error', async (t) => {
      // The service reads Date.now() with no injected clock, so the fake Date is
      // the only knob: the TTL expires on tick(), never on elapsed host time.
      t.mock.timers.enable({ apis: ['Date'] });
      let callCount = 0;
      const svc = new NpmService({
        cacheTtlMs: 1, // expire immediately
        fetcher: async () => {
          callCount++;
          if (callCount === 1) {
            return { ok: true, json: async () => ({ name: 'x', 'dist-tags': { latest: '1.0.0' } }) };
          }
          throw new Error('network down');
        },
      });

      // First call populates cache
      await svc.resolveVersion('x');
      // Expire the cache deterministically
      t.mock.timers.tick(5);
      // Second call fails but returns cached
      const result = await svc.resolveVersion('x');
      assert.strictEqual(result.version, '1.0.0');
    });

    it('should throw if no cache and fetch fails', async () => {
      const svc = new NpmService({
        fetcher: async () => { throw new Error('fail'); },
      });
      await assert.rejects(() => svc.resolveVersion('x'), /fail/);
    });

    it('should throw if packageName is missing', async () => {
      const svc = new NpmService({});
      await assert.rejects(() => svc.resolveVersion(''), /packageName is required/);
    });
  });

  describe('isInstalled', () => {
    it('should return true for installed packages', () => {
      // A fixture project, not this checkout: a workspace install hoists dependencies to the
      // repo root, so the project's own node_modules may hold none of them.
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-service-installed-'));
      try {
        fs.mkdirSync(path.join(cwd, 'node_modules', 'fixture-pkg'), { recursive: true });
        fs.writeFileSync(path.join(cwd, 'node_modules', 'fixture-pkg', 'package.json'), '{"name":"fixture-pkg","version":"1.0.0"}\n');
        const svc = new NpmService();
        assert.strictEqual(svc.isInstalled('fixture-pkg', cwd), true);
      } finally {
        fs.rmSync(cwd, { recursive: true, force: true });
      }
    });

    it('should return false for missing packages', () => {
      const svc = new NpmService();
      assert.strictEqual(svc.isInstalled('nonexistent-pkg-xyz', __dirname), false);
    });

    it('should return false for null args', () => {
      const svc = new NpmService();
      assert.strictEqual(svc.isInstalled(null, null), false);
    });
  });

  describe('install', () => {
    it('should throw if packageName is missing', async () => {
      const svc = new NpmService();
      await assert.rejects(() => svc.install('', '/tmp'), /packageName is required/);
    });

    it('should throw if cwd is missing', async () => {
      const svc = new NpmService();
      await assert.rejects(() => svc.install('lodash', ''), /cwd is required/);
    });

    // Note: Actual install tests are expensive and require network.
    // We test the interface contract and error handling.
    it('should handle install failure gracefully', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-svc-test-'));
      // No installTimeoutMs override: npm's own failure is what this asserts, and
      // the production default (120 s, tools/npm-service.js:15) is the longer bound.
      const svc = new NpmService();
      try {
        // Install a nonexistent package — should fail gracefully
        const result = await svc.install('this-package-does-not-exist-xyz', tmpDir);
        assert.strictEqual(result.success, false);
        assert.ok(result.stderr);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('cache management', () => {
    it('should clear all cache', async () => {
      const svc = new NpmService({
        fetcher: async () => ({ ok: true, json: async () => ({ name: 'x', 'dist-tags': { latest: '1.0.0' } }) }),
      });
      await svc.resolveVersion('a');
      await svc.resolveVersion('b');
      assert.strictEqual(svc.cacheStats().size, 2);

      svc.clearCache();
      assert.strictEqual(svc.cacheStats().size, 0);
    });

    it('should clear specific cache entry', async () => {
      const svc = new NpmService({
        fetcher: async () => ({ ok: true, json: async () => ({ name: 'x', 'dist-tags': { latest: '1.0.0' } }) }),
      });
      await svc.resolveVersion('a');
      await svc.resolveVersion('b');
      svc.clearCache('a');
      assert.strictEqual(svc.cacheStats().size, 1);
      assert.deepStrictEqual(svc.cacheStats().entries, ['b']);
    });
  });
});
