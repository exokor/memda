'use strict';

// The boot-wedge shape.
//
// A primary can boot, never open its listener, and hang alive indefinitely because
// runBootRepairs (a BULK_OPS member for budget/deadline purposes) was subject to
// ingest admission parking like any other bulk import, and a stuck-reporting WAL
// gauge kept the worker in hard tier forever (see the repair-controller tests
// for that half). runBootRepairs gates HTTP listener activation — it must never be
// parkable by admission control, regardless of its bulk budget classification.
//
// This suite exercises the pure, exported decision predicate that
// workers/db-owner-worker.js's _pump() calls, extracted into a testable helper
// rather than tested through an untested worker branch.

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ADMISSION_EXEMPT_OPS,
  getDbOwnerOpDeclaration,
  isAdmissionParkExempt,
  isAdmissionControlledOp,
  getAdmissionDispatchDecision,
} = require('../lib/db-owner-op-registry');

test('runBootRepairs is in BULK_OPS and in ADMISSION_EXEMPT_OPS', () => {
  assert.equal(getDbOwnerOpDeclaration('runBootRepairs').opClass, 'bulk',
    'runBootRepairs must stay bulk for budget/deadline purposes');
  assert.ok(ADMISSION_EXEMPT_OPS.has('runBootRepairs'),
    'runBootRepairs must be admission-parking exempt');
});

test('dispatch decision is dispatch for runBootRepairs, park for a non-exempt bulk op, under a hard-tier parked status', () => {
  const parkedStatus = { tier: 'hard', reason: 'wal', parked: true, delayMs: 0 };

  const bootRepairsDecl = getDbOwnerOpDeclaration('runBootRepairs');
  assert.equal(
    getAdmissionDispatchDecision('runBootRepairs', bootRepairsDecl, parkedStatus, { bootExemptEnabled: true }),
    'dispatch',
    'boot-critical op must dispatch even while the worker is hard-parked',
  );
  assert.equal(isAdmissionControlledOp('runBootRepairs', bootRepairsDecl, { bootExemptEnabled: true }), false);

  const incrementalDecl = getDbOwnerOpDeclaration('runIncrementalConversationImport');
  assert.equal(incrementalDecl.opClass, 'bulk');
  assert.equal(
    getAdmissionDispatchDecision('runIncrementalConversationImport', incrementalDecl, parkedStatus, { bootExemptEnabled: true }),
    'park',
    'a non-exempt bulk op must still park under hard tier',
  );
  assert.equal(isAdmissionControlledOp('runIncrementalConversationImport', incrementalDecl, { bootExemptEnabled: true }), true);
});

test('soft delay branch: exempt op is never delayed either', () => {
  const softStatus = { tier: 'soft', reason: 'wal', parked: false, delayMs: 50 };
  const bootRepairsDecl = getDbOwnerOpDeclaration('runBootRepairs');
  assert.equal(
    getAdmissionDispatchDecision('runBootRepairs', bootRepairsDecl, softStatus, { bootExemptEnabled: true }),
    'dispatch',
  );
  const incrementalDecl = getDbOwnerOpDeclaration('runIncrementalConversationImport');
  assert.equal(
    getAdmissionDispatchDecision('runIncrementalConversationImport', incrementalDecl, softStatus, { bootExemptEnabled: true }),
    'delay',
  );
});

test('CTM_ADMISSION_BOOT_EXEMPT=0 restores the old parking behavior', () => {
  const bootRepairsDecl = getDbOwnerOpDeclaration('runBootRepairs');
  const parkedStatus = { tier: 'hard', reason: 'wal', parked: true, delayMs: 0 };

  // Proves the switch actually gates the behavior (not a dead flag).
  assert.equal(isAdmissionParkExempt('runBootRepairs', { bootExemptEnabled: false }), false);
  assert.equal(
    getAdmissionDispatchDecision('runBootRepairs', bootRepairsDecl, parkedStatus, { bootExemptEnabled: false }),
    'park',
    'with the exemption disabled, runBootRepairs must park exactly like any other bulk op',
  );

  // Proves ON is the source default: no bootExemptEnabled override, only the env var,
  // set/restored around the assertion per repo test rules (never at module top level).
  const original = process.env.CTM_ADMISSION_BOOT_EXEMPT;
  try {
    delete process.env.CTM_ADMISSION_BOOT_EXEMPT;
    assert.equal(isAdmissionParkExempt('runBootRepairs'), true, 'unset env must default to exempt (ON)');
    process.env.CTM_ADMISSION_BOOT_EXEMPT = '0';
    assert.equal(isAdmissionParkExempt('runBootRepairs'), false, "'0' must disable the exemption");
    process.env.CTM_ADMISSION_BOOT_EXEMPT = '1';
    assert.equal(isAdmissionParkExempt('runBootRepairs'), true, 'any non-"0" value must keep it enabled (never === "1" gated)');
  } finally {
    if (original === undefined) delete process.env.CTM_ADMISSION_BOOT_EXEMPT;
    else process.env.CTM_ADMISSION_BOOT_EXEMPT = original;
  }
});

test('non-exempt ops are unaffected by the boot-exempt switch', () => {
  const decl = getDbOwnerOpDeclaration('runContentRowsBackfillSweep');
  assert.equal(decl.opClass, 'bulk');
  assert.equal(isAdmissionParkExempt('runContentRowsBackfillSweep', { bootExemptEnabled: true }), false);
  assert.equal(isAdmissionControlledOp('runContentRowsBackfillSweep', decl, { bootExemptEnabled: true }), true);
});
