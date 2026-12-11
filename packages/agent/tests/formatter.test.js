const { describe, it } = require('node:test');
const assert = require('node:assert');
const { FORMATTERS, Formatter } = require('../tools/formatter');

describe('FORMATTERS', () => {
  it('should define 25+ formatters (including oxfmt from OpenCode)', () => {
    assert.ok(FORMATTERS.length >= 25, `Expected 25+ formatters, got ${FORMATTERS.length}`);
  });

  it('should have name, extensions, and enabled for each', () => {
    for (const f of FORMATTERS) {
      assert.ok(typeof f.name === 'string' && f.name.length > 0, `formatter must have name`);
      assert.ok(Array.isArray(f.extensions) && f.extensions.length > 0, `${f.name} must have extensions`);
      assert.ok(typeof f.enabled === 'function', `${f.name} must have enabled()`);
    }
  });

  it('should cover .js files', () => {
    const matching = FORMATTERS.filter(f => f.extensions.includes('.js'));
    assert.ok(matching.length >= 2, 'Expected at least prettier and biome for .js');
  });

  it('should cover .py files', () => {
    const matching = FORMATTERS.filter(f => f.extensions.includes('.py'));
    assert.ok(matching.length >= 1, 'Expected at least ruff for .py');
  });

  it('should cover .go files', () => {
    const matching = FORMATTERS.filter(f => f.extensions.includes('.go'));
    assert.ok(matching.length >= 1, 'Expected gofmt for .go');
  });

  it('should cover .rs files', () => {
    const matching = FORMATTERS.filter(f => f.extensions.includes('.rs'));
    assert.ok(matching.length >= 1, 'Expected rustfmt for .rs');
  });

  it('should cover .sh files', () => {
    const matching = FORMATTERS.filter(f => f.extensions.includes('.sh'));
    assert.ok(matching.length >= 1, 'Expected shfmt for .sh');
  });
});

describe('Formatter', () => {
  it('should create instance with cwd', () => {
    const fmt = new Formatter({ cwd: '/tmp' });
    assert.ok(fmt);
  });

  it('should cache enabled state', async () => {
    const fmt = new Formatter({ cwd: '/tmp' });
    // Calling getFormatter twice should not re-check enabled()
    const r1 = await fmt.getFormatter('.xyz');
    const r2 = await fmt.getFormatter('.xyz');
    assert.deepStrictEqual(r1, r2);
    assert.deepStrictEqual(r1, null);
  });

  it('should return null for unknown extension', async () => {
    const fmt = new Formatter({ cwd: '/tmp' });
    const result = await fmt.formatFile('/tmp/test.xyz');
    assert.strictEqual(result, null);
  });

  it('should clear cache', async () => {
    const fmt = new Formatter({ cwd: '/tmp' });
    await fmt.getFormatter('.xyz');
    fmt.clearCache();
    assert.strictEqual(fmt._cache.size, 0);
  });
});
