'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  EvidenceLedger,
  assessRedriveWinnability,
  finalizationCanSupplyVerification,
} = require('../coding/completion-audit');

// A2 (closed loop). The loop must not end a turn on a PREDICTION -- "post-loop
// finalization will supply verification evidence, so redriving cannot win".
// When that prediction is wrong the run ends with the requirement unproven and
// nothing re-enters the loop, so a winnable redrive is never attempted.

function ledgerWith(entries) {
  const ledger = new EvidenceLedger();
  for (const e of entries) {
    ledger.entries.push({
      kind: e.kind,
      pass: e.pass,
      files: [],
      authoritative: true,
      detail: { command: e.command },
      observedRevision: ledger.revision,
      timestamp: new Date().toISOString(),
      index: ledger.entries.length,
    });
  }
  return ledger;
}

const req = () => ({ requirement: { id: 'r1', text: 'the suite passes', kind: 'statement', fromTodo: false } });

test('promise is UNKEEPABLE when no verifier is configured', () => {
  const v = finalizationCanSupplyVerification({ hooksConfigured: false, evidenceLedger: ledgerWith([]) });
  assert.equal(v.canSupply, false);
  assert.equal(v.reason, 'no_verifier_configured');
});

test('promise is UNKEEPABLE when the ledger already holds a failing verification', () => {
  const v = finalizationCanSupplyVerification({
    hooksConfigured: true,
    evidenceLedger: ledgerWith([{ kind: 'test_run', pass: false, command: 'npx playwright test' }]),
  });
  assert.equal(v.canSupply, false, 'finalization cannot turn a failing check into a passing one');
  assert.equal(v.reason, 'ledger_shows_failing_verification');
  assert.equal(v.command, 'npx playwright test');
});

test('promise is KEEPABLE when a verifier is configured and nothing has failed', () => {
  const v = finalizationCanSupplyVerification({
    hooksConfigured: true,
    evidenceLedger: ledgerWith([{ kind: 'test_run', pass: true, command: 'npm test' }]),
  });
  assert.equal(v.canSupply, true);
  assert.equal(v.reason, '');
});

test('a red suite makes the requirement winnable again, so the loop redrives', () => {
  const ledger = ledgerWith([{ kind: 'test_run', pass: false, command: 'npx playwright test' }]);
  const promise = finalizationCanSupplyVerification({ hooksConfigured: true, evidenceLedger: ledger });

  const suppressed = assessRedriveWinnability({
    unproven: [req()],
    availableToolClasses: new Set(['coverage', 'verification']),
    finalizationSupplied: new Set(['verification']), // the OLD unconditional promise
  });
  assert.equal(suppressed.winnable, false, 'baseline: the old behaviour ends the turn');
  assert.equal(suppressed.reason, 'finalization_supplies');

  const checked = assessRedriveWinnability({
    unproven: [req()],
    availableToolClasses: new Set(['coverage', 'verification']),
    finalizationSupplied: promise.canSupply ? new Set(['verification']) : new Set(),
  });
  assert.equal(checked.winnable, true, 'with the promise tested, the redrive is allowed');
});

test('regression: a keepable promise still suppresses, so the waste case stays fixed', () => {
  const ledger = ledgerWith([{ kind: 'test_run', pass: true, command: 'npm test' }]);
  const promise = finalizationCanSupplyVerification({ hooksConfigured: true, evidenceLedger: ledger });
  const checked = assessRedriveWinnability({
    unproven: [req()],
    availableToolClasses: new Set(['coverage', 'verification']),
    finalizationSupplied: promise.canSupply ? new Set(['verification']) : new Set(),
  });
  assert.equal(checked.winnable, false);
  assert.equal(checked.reason, 'finalization_supplies');
});
