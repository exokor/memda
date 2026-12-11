'use strict';
/**
 * Item H — pluggable trigger types.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const {
  registerTrigger,
  getTrigger,
  listTriggerTypes,
} = require('../skills/trigger-registry');

describe('trigger registry', () => {
  it('bundles interval, manual, webhook, event triggers', () => {
    const types = listTriggerTypes();
    assert.ok(types.includes('interval'));
    assert.ok(types.includes('manual'));
    assert.ok(types.includes('webhook'));
    assert.ok(types.includes('event'));
  });

  it('manual + webhook + event do not auto-fire', () => {
    for (const t of ['manual', 'webhook', 'event']) {
      const handler = getTrigger(t);
      assert.strictEqual(handler.shouldFire({}, {}), false, `${t} should not auto-fire`);
    }
  });

  it('the interval trigger admits the existing due/backoff decision path', () => {
    assert.strictEqual(getTrigger('interval').shouldFire({}, {}), true);
  });

  it('webhook handler exposes a dispatch function', () => {
    const handler = getTrigger('webhook');
    assert.strictEqual(typeof handler.dispatch, 'function');
  });

  it('registerTrigger validates input', () => {
    assert.throws(() => registerTrigger(null));
    assert.throws(() => registerTrigger({}));
    assert.throws(() => registerTrigger({ type: 'x' })); // no shouldFire
    assert.throws(() => registerTrigger({ type: 'x', shouldFire: 'not fn' }));
  });

  it('register/deregister with prior restoration', () => {
    const dereg = registerTrigger({
      type: 'manual',
      label: 'Override manual',
      shouldFire: () => true, // intentionally different from default
    });
    assert.strictEqual(getTrigger('manual').shouldFire({}, {}), true);
    dereg();
    // Restored to default — does NOT auto-fire
    assert.strictEqual(getTrigger('manual').shouldFire({}, {}), false);
  });

  it('returns null for unknown trigger type', () => {
    assert.strictEqual(getTrigger('definitely-not-real'), null);
  });

  it('listTriggerTypes is sorted', () => {
    const list = listTriggerTypes();
    const sorted = [...list].sort();
    assert.deepStrictEqual(list, sorted);
  });
});
