'use strict';

// github-session-context compares stored machine ids through ONE
// helper, sameMachineOrPrior, so an id the identity file records as this machine's prior is
// accepted while a foreign id keeps account_machine_mismatch.

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  sameMachineOrPrior,
  readSessionSelector,
  publicSelectionWorld,
} = require('../lib/github-session-context');

const SELECTOR = { version: 1, machineId: 'ctm-old', accountId: '11111111-1111-4111-8111-111111111111' };

test('sameMachineOrPrior: equal, prior, and foreign ids', () => {
  assert.equal(sameMachineOrPrior('a', 'a', []), true);
  assert.equal(sameMachineOrPrior('old', 'new', ['old']), true);
  assert.equal(sameMachineOrPrior('other', 'new', ['old']), false);
  assert.equal(sameMachineOrPrior('old', 'new', undefined), false);
  assert.equal(sameMachineOrPrior('', 'new', ['']), false);
});

test('readSessionSelector accepts a prior id and rejects a foreign one', () => {
  const ok = readSessionSelector(SELECTOR, { machineId: 'ctm-new', priors: ['ctm-old'] });
  assert.equal(ok.machineId, 'ctm-new');
  assert.throws(() => readSessionSelector(SELECTOR, { machineId: 'ctm-new', priors: [] }), (e) => e.code === 'account_machine_mismatch');
  assert.throws(() => readSessionSelector(SELECTOR, { machineId: 'ctm-new', priors: ['x'] }), (e) => e.code === 'account_machine_mismatch');
});

test('publicSelectionWorld accepts a prior owner id and rejects a foreign one', () => {
  const snap = { ownerMachineId: 'ctm-old', revision: 2, accounts: [], bindings: { machine: null, projects: {} } };
  assert.equal(publicSelectionWorld(snap, 'ctm-new', ['ctm-old']).revision, 2);
  assert.throws(() => publicSelectionWorld(snap, 'ctm-new', []), (e) => e.code === 'account_machine_mismatch');
});
