const { describe, it } = require('node:test');
const assert = require('node:assert');
const AdapterBase = require('../adapters/adapter-base');

describe('AdapterBase', () => {
  it('should store name', () => {
    const adapter = new AdapterBase('test');
    assert.strictEqual(adapter.name, 'test');
  });

  it('poll() should throw not implemented', async () => {
    const adapter = new AdapterBase('test');
    await assert.rejects(() => adapter.poll(null), { message: 'test.poll() not implemented' });
  });

  it('normalize() should throw not implemented', () => {
    const adapter = new AdapterBase('test');
    assert.throws(() => adapter.normalize({}), { message: 'test.normalize() not implemented' });
  });
});
