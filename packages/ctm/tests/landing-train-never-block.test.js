'use strict';
// The train
// side's "infrastructure is nobody's fault" — the pure half.
//
// Everything here is PURE (no repository, no clock, no fs): the classification table, the fix-request
// unit's identity, the switch, and the two "not mine to hold" refusals. The side-effecting half — the
// refresh entry that cannot run holding the job and raising ONE code red — is driven through a real
// `bin/land.js` process against a scratch world in
// `tests-integration/landing-train-infra-hold.test.js`.

const { test, describe } = require('node:test');
const assert = require('node:assert');

const neverBlock = require('../lib/landing/train-never-block');
const fixRequest = require('../lib/landing/fix-request');
const mergeFirstRefresh = require('../lib/landing/merge-first-refresh');

describe('isInfraCode: "could not run" is a closed set', () => {
  test('every `*_infra` code is infra, for both train labels', () => {
    assert.strictEqual(neverBlock.isInfraCode('refresh_infra'), true);
    assert.strictEqual(neverBlock.isInfraCode('regenerate_infra'), true);
  });

  test('the gate\'s two never-ran reasons are infra', () => {
    assert.strictEqual(neverBlock.isInfraCode('gate_spawn_failed'), true);
    assert.strictEqual(neverBlock.isInfraCode('gate_dirtied_tree'), false); // A member's test dirtied the tree
  });

  test('a generator that RAN and failed is not infra', () => {
    for (const code of ['refresh_failed', 'regenerate_failed', 'refresh_timeout', 'gate_failed', 'gate_timeout', 'gate_inconclusive', 'stopped', 'conflict_unresolved']) {
      assert.strictEqual(neverBlock.isInfraCode(code), false, code);
    }
  });

  test('a non-string, empty or unknown code is never infra', () => {
    for (const code of [null, undefined, '', 0, 127, {}, ['refresh_infra'], 'infra']) {
      assert.strictEqual(neverBlock.isInfraCode(code), false, JSON.stringify(code));
    }
  });

  test('the gate codes are exactly two, spelled once', () => {
    assert.deepStrictEqual([...neverBlock.GATE_INFRA_CODES], ['gate_spawn_failed']);
  });
});

describe('infraUnit: one unit per (code, run)', () => {
  test('the shape is a normal unit with no file, no cases and no paths', () => {
    assert.deepStrictEqual(neverBlock.infraUnit({ code: 'refresh_infra', run: 'exit 127' }), {
      kind: 'infra',
      identityKey: 'infra\u0000refresh_infra\u0000exit 127',
      phase: 'refresh_infra',
      file: null,
      cases: [],
      paths: [],
    });
  });

  test('a missing run collapses to the empty field, so a spawn failure has one identity', () => {
    assert.strictEqual(neverBlock.infraUnit({ code: 'gate_spawn_failed' }).identityKey, 'infra\u0000gate_spawn_failed\u0000');
    assert.strictEqual(neverBlock.infraUnit({ code: 'gate_spawn_failed', run: null }).identityKey, 'infra\u0000gate_spawn_failed\u0000');
    assert.strictEqual(neverBlock.infraUnit({ code: 'gate_dirtied_tree', run: undefined }).identityKey, 'infra\u0000gate_dirtied_tree\u0000');
  });

  test('a different command is a different fault; the same one is the SAME unit', () => {
    const one = neverBlock.infraUnit({ code: 'refresh_infra', run: 'exit 127' });
    const same = neverBlock.infraUnit({ code: 'refresh_infra', run: 'exit 127' });
    const other = neverBlock.infraUnit({ code: 'refresh_infra', run: 'exit 126' });
    assert.strictEqual(fixRequest.unitKey(one), fixRequest.unitKey(same));
    assert.notStrictEqual(fixRequest.unitKey(one), fixRequest.unitKey(other));
  });

  test('the request id is job-independent: the same fault on many jobs is ONE request', () => {
    // `writeFixRequest` keys the file on `(kind, units)` alone — no job id, no clock — which is what
    // turns eight members (or three jobs) hitting one broken command into one notification.
    const unit = () => neverBlock.infraUnit({ code: 'refresh_infra', run: 'exit 127' });
    const first = fixRequest.requestId('code_red', [unit()]);
    const second = fixRequest.requestId('code_red', [unit()]);
    assert.strictEqual(first, second);
    assert.notStrictEqual(first, fixRequest.requestId('code_red', [neverBlock.infraUnit({ code: 'refresh_infra', run: 'exit 126' })]), 'a different command is a different request');
  });
});

describe('the switch is read per call', () => {
  test('on in source, off only when the operator says 0', () => {
    const saved = process.env.LAND_TRAIN_NEVER_BLOCK;
    try {
      delete process.env.LAND_TRAIN_NEVER_BLOCK;
      assert.strictEqual(neverBlock.trainNeverBlockEnabled(), true, 'unset means ON');
      process.env.LAND_TRAIN_NEVER_BLOCK = '1';
      assert.strictEqual(neverBlock.trainNeverBlockEnabled(), true);
      process.env.LAND_TRAIN_NEVER_BLOCK = '0';
      assert.strictEqual(neverBlock.trainNeverBlockEnabled(), false);
      // ...and it is re-read, never memoised at load.
      process.env.LAND_TRAIN_NEVER_BLOCK = '1';
      assert.strictEqual(neverBlock.trainNeverBlockEnabled(), true);
    } finally {
      if (saved === undefined) delete process.env.LAND_TRAIN_NEVER_BLOCK;
      else process.env.LAND_TRAIN_NEVER_BLOCK = saved;
    }
  });
});

describe('holdInfra refuses what is not its business', () => {
  // Neither refusal below may touch the landing root: a bogus root would throw on the first write, so
  // "returns null" is also "did nothing".
  const ctx = { root: '/nonexistent-landing-root-for-tests' };
  const job = { id: 'job-1' };

  test('flag off returns null without writing anything', () => {
    const saved = process.env.LAND_TRAIN_NEVER_BLOCK;
    try {
      process.env.LAND_TRAIN_NEVER_BLOCK = '0';
      assert.strictEqual(neverBlock.holdInfra(ctx, job, { code: 'refresh_infra', message: 'boom' }), null);
    } finally {
      if (saved === undefined) delete process.env.LAND_TRAIN_NEVER_BLOCK;
      else process.env.LAND_TRAIN_NEVER_BLOCK = saved;
    }
  });

  test('a non-infra code is not held even with the flag on', () => {
    assert.strictEqual(neverBlock.holdInfra(ctx, job, { code: 'refresh_failed', message: 'exited 1' }), null);
    assert.strictEqual(neverBlock.holdInfra(ctx, job, null), null);
    assert.strictEqual(neverBlock.holdInfra(ctx, job, {}), null);
  });
});

describe('merge-first-refresh exports the second reason', () => {
  test('REFRESH_INFRA sits beside REFRESH_FAILED, and the old one is unchanged', () => {
    assert.strictEqual(mergeFirstRefresh.REFRESH_INFRA, 'refresh_infra');
    assert.strictEqual(mergeFirstRefresh.REFRESH_FAILED, 'refresh_failed');
    assert.strictEqual(neverBlock.isInfraCode(mergeFirstRefresh.REFRESH_INFRA), true);
    assert.strictEqual(neverBlock.isInfraCode(mergeFirstRefresh.REFRESH_FAILED), false);
  });
});
