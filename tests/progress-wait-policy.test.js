'use strict';
// @test-inputs: ../tools/test-slot-broker/parts/03-progress-wait.js ../tools/test-admission-policy.js
//
// A PROGRESS WAIT is the one local wait this policy adds: a registered, willing test-slot poll that got no
// lease is a LOCAL wait -- it restarts the 120 s admission clock instead of consuming it -- when the
// requester's own family already holds a granted lease or an interactive requester was
// deferred to the armed interactive reserve. This file pins the pure decisions directly:
// `isProgressWait` (the classifier), `familyHoldsLease` (its one filesystem read) and
// `growthWaitLocalEnabled`. No broker is constructed, no directory is created and no
// process is spawned -- every case is a direct call against a hand-built object.
//
// All fixtures are synthetic: made-up family ids, tenant ids and cpu ceilings. No real host, session,
// person or business scenario appears here.
//
// Tier: unit.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const { isProgressWait, familyHoldsLease } = require('../tools/test-slot-broker/parts/03-progress-wait');
const { growthWaitLocalEnabled } = require('../tools/test-admission-policy');
const projectObserved = require('../tools/test-slot-broker/parts/01-project-observed');

// A `_lastSelection` shape as the broker writes it (init/02.js#_fairAttempt). Only the fields the
// classifier reads are named; the caller overrides what it needs.
const selection = (over = {}) => ({ requestId: 'req-1', mine: false, siblingDeferral: false, selectedInteractive: false, reserve: 0, ...over });

// A broker-like object for `familyHoldsLease`: `dir`/`family` plus the broker's own `_readOwner`, and
// an fs double whose `readdirSync` returns `entries` (or throws when asked to). `owners` is keyed by
// the exact path `familyHoldsLease` builds, so no test depends on the real filesystem.
function brokerLike({ dir = '/synthetic-broker', family = 'gate-run-a', entries = [], owners = {}, readdirThrows = false } = {}) {
  return {
    dir,
    family,
    fs: {
      readdirSync: () => {
        if (readdirThrows) { const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error; }
        return entries;
      },
    },
    _readOwner: (file) => (Object.prototype.hasOwnProperty.call(owners, file) ? owners[file] : null),
  };
}
const ownerFile = (dir, entry) => path.join(dir, entry, 'owner.json');
// The UNREADABLE sentinel carries no `family` (init/01.js sets it to Object.freeze({unreadable:true})).
const UNREADABLE = Object.freeze({ unreadable: true });

// ================================================================================================
// The switch (default ON in source; only the literal '0' turns it off)
// ================================================================================================

test('unset, empty and any non-"0" value read ON; only the literal "0" is off', () => {
  assert.equal(growthWaitLocalEnabled(undefined), true, 'an undefined environment is ON');
  assert.equal(growthWaitLocalEnabled({}), true, 'an environment with no factor is ON');
  assert.equal(growthWaitLocalEnabled({ CTM_TEST_GROWTH_WAIT_LOCAL: '' }), true, 'empty is ON');
  assert.equal(growthWaitLocalEnabled({ CTM_TEST_GROWTH_WAIT_LOCAL: '1' }), true);
  assert.equal(growthWaitLocalEnabled({ CTM_TEST_GROWTH_WAIT_LOCAL: 'false' }), true, 'only the literal "0" is off');
  assert.equal(growthWaitLocalEnabled({ CTM_TEST_GROWTH_WAIT_LOCAL: '0' }), false);
});

// ================================================================================================
// The classifier
// ================================================================================================

test('an absent or non-object selection is never a progress wait', () => {
  assert.equal(isProgressWait(), false, 'no arguments at all');
  assert.equal(isProgressWait({}), false);
  assert.equal(isProgressWait({ selection: null, familyHoldsLease: true }), false);
  assert.equal(isProgressWait({ selection: 'req-1', familyHoldsLease: true }), false, 'a non-object selection is dismissed, never coerced');
  assert.equal(isProgressWait({ selection: true, familyHoldsLease: true }), false);
});

test('this request\'s own selection is never a progress wait (it is not a deferral)', () => {
  assert.equal(isProgressWait({ selection: selection({ mine: true }), familyHoldsLease: true }), false);
  assert.equal(isProgressWait({ selection: selection({ mine: true, selectedInteractive: true, reserve: 2 }), requesterInteractive: true }), false, '(b) cannot rescue a selection that is ours');
});

test('a sibling deferral is classified once and never again as a progress wait', () => {
  assert.equal(isProgressWait({ selection: selection({ siblingDeferral: true }), familyHoldsLease: true }), false);
  assert.equal(isProgressWait({ selection: selection({ siblingDeferral: true, selectedInteractive: true, reserve: 2 }), requesterInteractive: true }), false);
});

test('the requester\'s family holding a granted lease is a progress wait', () => {
  assert.equal(isProgressWait({ selection: selection(), familyHoldsLease: true }), true);
  // (a) is independent of interactivity and of the (b) terms: a non-interactive requester, no
  // interactive head and no armed reserve still gets the local wait on the strength of (a) alone.
  assert.equal(isProgressWait({ selection: selection({ selectedInteractive: false, reserve: 0 }), familyHoldsLease: true, requesterInteractive: false }), true);
});

test('only a strict `true` counts -- a truthy or absent value is not a lease', () => {
  assert.equal(isProgressWait({ selection: selection(), familyHoldsLease: false }), false);
  assert.equal(isProgressWait({ selection: selection(), familyHoldsLease: undefined }), false);
  assert.equal(isProgressWait({ selection: selection(), familyHoldsLease: 'true' }), false, 'a string is not the boolean the broker passes');
  assert.equal(isProgressWait({ selection: selection(), familyHoldsLease: 1 }), false);
});

test('an interactive requester deferred to an interactive reserve row with the reserve armed is a progress wait', () => {
  assert.equal(isProgressWait({ selection: selection({ selectedInteractive: true, reserve: 2 }), requesterInteractive: true }), true);
});

test('each term is required -- non-interactive requester, non-interactive head, or an unarmed reserve is not', () => {
  assert.equal(isProgressWait({ selection: selection({ selectedInteractive: true, reserve: 2 }), requesterInteractive: false }), false, 'a non-interactive requester keeps the budget');
  assert.equal(isProgressWait({ selection: selection({ selectedInteractive: false, reserve: 2 }), requesterInteractive: true }), false, 'the head must be an interactive row');
  assert.equal(isProgressWait({ selection: selection({ selectedInteractive: true, reserve: 0 }), requesterInteractive: true }), false, 'reserve 0 (outside the C - R band) is ordinary contention');
  assert.equal(isProgressWait({ selection: selection({ selectedInteractive: true, reserve: undefined }), requesterInteractive: true }), false, 'an absent reserve is never armed');
});

test('with the switch off every case is false, including a family lease', () => {
  const env = { CTM_TEST_GROWTH_WAIT_LOCAL: '0' };
  assert.equal(isProgressWait({ selection: selection(), familyHoldsLease: true, env }), false);
  assert.equal(isProgressWait({ selection: selection({ selectedInteractive: true, reserve: 2 }), requesterInteractive: true, env }), false);
  // The same two arguments with the switch on are true, so the switch is the only difference.
  assert.equal(isProgressWait({ selection: selection(), familyHoldsLease: true, env: {} }), true);
  assert.equal(isProgressWait({ selection: selection({ selectedInteractive: true, reserve: 2 }), requesterInteractive: true, env: {} }), true);
});

// ================================================================================================
// familyHoldsLease — the one filesystem read behind the family-lease check
// ================================================================================================

test('familyHoldsLease: an unusable broker or a broker without a family holds nothing', () => {
  assert.equal(familyHoldsLease(), false);
  assert.equal(familyHoldsLease(null), false);
  assert.equal(familyHoldsLease({ dir: '/d', family: 'fam', _readOwner: () => ({ family: 'fam' }) }), false, 'with no fs double it falls back to the real fs, whose read of the missing dir is caught');
  assert.equal(familyHoldsLease({ dir: 7, family: 'fam', _readOwner: () => ({ family: 'fam' }) }), false, 'a non-string dir holds nothing');
  assert.equal(familyHoldsLease({ dir: '/d', family: 'fam' }), false, 'a broker whose _readOwner is not a function holds nothing');
  assert.equal(familyHoldsLease(brokerLike({ family: '' })), false, 'an empty family is no family');
  assert.equal(familyHoldsLease(brokerLike({ family: null })), false);
});

test('familyHoldsLease: a claim whose owner.json names this family is a held lease', () => {
  const dir = '/synthetic-broker';
  const broker = brokerLike({ dir, family: 'gate-run-a', entries: ['7', 'tokens'], owners: { [ownerFile(dir, '7')]: { pid: 42, family: 'gate-run-a' } } });
  assert.equal(familyHoldsLease(broker), true);
  // A directory that is not a numbered cpu slot is skipped, never read as a claim.
  assert.equal(broker._readOwner(ownerFile(dir, 'tokens')), null, 'the fixture never stores an owner under a non-numeric entry');
});

test('familyHoldsLease: a claim of another family, or none at all, is not a held lease', () => {
  const dir = '/synthetic-broker';
  const other = brokerLike({ dir, family: 'gate-run-a', entries: ['0', '1'], owners: { [ownerFile(dir, '0')]: { pid: 1, family: 'gate-run-b' }, [ownerFile(dir, '1')]: { pid: 2, family: 'gate-run-c' } } });
  assert.equal(familyHoldsLease(other), false, 'a different family holds the lease, not ours');
  assert.equal(familyHoldsLease(brokerLike({ dir, family: 'gate-run-a', entries: ['0'] })), false, 'an absent owner.json (null) holds nothing');
});

test('familyHoldsLease: an absent or unreadable stamp is skipped, and a later matching claim still counts', () => {
  const dir = '/synthetic-broker';
  const broker = brokerLike({
    dir, family: 'gate-run-a', entries: ['0', '1', '2', '3'],
    owners: {
      [ownerFile(dir, '0')]: null,              // ENOENT: no stamp
      [ownerFile(dir, '1')]: UNREADABLE,        // torn/corrupt stamp: no family
      [ownerFile(dir, '2')]: { pid: 5, family: 'gate-run-z' },
      [ownerFile(dir, '3')]: { pid: 6, family: 'gate-run-a' },
    },
  });
  assert.equal(familyHoldsLease(broker), true, 'the fourth claim is ours even though the first three are not');
});

test('familyHoldsLease: a broker dir that cannot be read holds nothing (never throws)', () => {
  assert.equal(familyHoldsLease(brokerLike({ family: 'gate-run-a', readdirThrows: true })), false);
});

test('familyHoldsLease: only numbered entries are probed -- a directory of non-claims holds nothing', () => {
  const dir = '/synthetic-broker';
  const seen = [];
  const broker = brokerLike({ dir, family: 'gate-run-a', entries: ['tokens', '.lock', 'admission-lock'] });
  broker._readOwner = (file) => { seen.push(file); return { pid: 1, family: 'gate-run-a' }; };
  assert.equal(familyHoldsLease(broker), false);
  assert.deepEqual(seen, [], 'no non-numeric entry is ever read as a claim');
});

// ================================================================================================
// wiring — init/02.js reaches the classifier through `projectObserved`
// ================================================================================================

test('wiring: parts/01 re-exports the classifier and the lease scan the broker calls', () => {
  assert.equal(projectObserved.isProgressWait, isProgressWait, 'init/02.js calls projectObserved.isProgressWait');
  assert.equal(projectObserved.familyHoldsLease, familyHoldsLease, 'init/02.js calls projectObserved.familyHoldsLease');
});
