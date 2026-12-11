'use strict';

// The adapter receipt copies the
// host-carried launch-environment record like the recipe -- a valid record is copied, an invalid or absent
// one never survives on the target (a host reply is authoritative, so a stale record is deleted).

const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const test = require('node:test');
const { describe } = require('node:test');

const { applyModelHostReceipt, applyStartedModelHostReceipt } = require('../lib/model-host-receipt');

const record = () => ({ rule: 2, state: 'captured', values: { FOO: 'x' }, reason: null });
const emptyRecord = () => ({ rule: 2, state: 'captured-empty', values: {}, reason: null });

describe('model host receipt carries the launch environment', () => {
  test('a valid record is copied onto the target (and re-normalized, never taken as itself)', () => {
    const target = {};
    applyModelHostReceipt(target, { launchEnvironment: record() });
    assert.deepEqual(target.launchEnvironment, { rule: 2, state: 'captured', values: { FOO: 'x' }, reason: null });
    assert.equal(Object.isFrozen(target.launchEnvironment), true);
    assert.notEqual(target.launchEnvironment, undefined);
  });

  test('a captured-empty record round-trips as captured-empty', () => {
    const target = {};
    applyModelHostReceipt(target, { launchEnvironment: emptyRecord() });
    assert.deepEqual(target.launchEnvironment, { rule: 2, state: 'captured-empty', values: {}, reason: null });
  });

  test('an unavailable record round-trips with its reason', () => {
    const target = {};
    applyModelHostReceipt(target, { launchEnvironment: { rule: 2, state: 'unavailable', values: null, reason: 'credential_keys' } });
    assert.deepEqual(target.launchEnvironment, { rule: 2, state: 'unavailable', values: null, reason: 'credential_keys' });
  });

  test('an invalid record ({rule: 1} or a state that disagrees with its values) never reaches the target', () => {
    for (const invalid of [
      { rule: 1, state: 'captured', values: { FOO: 'x' }, reason: null },
      { rule: 2, state: 'captured', values: {}, reason: null },
      { rule: 2, state: 'captured', values: { FOO: 7 }, reason: null },
      { rule: 2, state: 'unavailable', values: null, reason: 'invented_reason' },
      { rule: 2, state: 'unknown', values: null, reason: null },
      'not-a-record',
      null,
    ]) {
      const target = {};
      applyModelHostReceipt(target, { launchEnvironment: invalid });
      assert.equal('launchEnvironment' in target, false, `${JSON.stringify(invalid)} must not be copied`);
    }
  });

  test('a receipt with no record deletes a stale target.launchEnvironment', () => {
    const target = { launchEnvironment: record() };
    applyModelHostReceipt(target, {});
    assert.equal('launchEnvironment' in target, false);
    const invalid = { launchEnvironment: record() };
    applyModelHostReceipt(invalid, { launchEnvironment: { rule: 1 } });
    assert.equal('launchEnvironment' in invalid, false, 'an invalid receipt also clears the stale record');
  });

  test('the started receipt path copies, drops and clears the record the same way', () => {
    const started = () => {
      const adapter = { started: false, _events: new EventEmitter() };
      return adapter;
    };
    const copied = started();
    applyStartedModelHostReceipt(copied, { pid: 4242, cols: 40, rows: 8, launchEnvironment: record() });
    assert.deepEqual(copied.launchEnvironment, { rule: 2, state: 'captured', values: { FOO: 'x' }, reason: null });
    assert.equal(copied.started, true);

    const invalid = started();
    invalid.launchEnvironment = record();
    applyStartedModelHostReceipt(invalid, { pid: 4242, launchEnvironment: { rule: 1 } });
    assert.equal('launchEnvironment' in invalid, false);

    const absent = started();
    absent.launchEnvironment = record();
    applyStartedModelHostReceipt(absent, { pid: 4242 });
    assert.equal('launchEnvironment' in absent, false, 'a started reply with no record clears the stale one');
  });

  test('the record rides alongside the other three host-carried fields', () => {
    const target = {};
    applyModelHostReceipt(target, { sessionId: 'wp1-receipt', modelProcessGeneration: 7, modelStorageRoots: { HOME: '/h' },
      launchEnvironment: record() });
    assert.equal(target.modelProcessGeneration, 7);
    assert.deepEqual(target.modelStorageRoots, { HOME: '/h' });
    assert.deepEqual(target.launchEnvironment, { rule: 2, state: 'captured', values: { FOO: 'x' }, reason: null });
  });
});
