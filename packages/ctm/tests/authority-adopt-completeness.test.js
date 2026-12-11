'use strict';

// Completeness contract for public/js/authority-adopt-rules.js: every field the
// classifier (lib/terminal-authority-divergence.js COMPARED_FIELDS) can name a divergence in MUST
// have an adopt rule or a documented exemption. Nothing is silently unhandled: a field added to
// the classifier with no matching entry in ADOPT_RULES must fail this test, not ride the 45s timer
// to a 4011 close the way an unadopted field once did.
//
// Red-proof: temporarily add a fake field to COMPARED_FIELDS with no ADOPT_RULES entry and confirm
// this test fails (see the note at the bottom of this file).

const test = require('node:test');
const assert = require('node:assert/strict');
const { COMPARED_FIELDS } = require('../lib/terminal-authority-divergence');
const AuthorityAdoptRules = require('../public/js/authority-adopt-rules');

const VALID_NON_EXEMPT_RULES = new Set(['void-lease', 'remeasure', 'requery-activation']);

test('every COMPARED_FIELDS entry has an ADOPT_RULES entry', () => {
  for (const field of COMPARED_FIELDS) {
    const rule = AuthorityAdoptRules.ruleFor(field);
    assert.ok(rule !== null, `field "${field}" from COMPARED_FIELDS has no adopt rule at all`);
  }
});

test('every rule is either a known non-exempt kind or a documented exemption', () => {
  for (const field of COMPARED_FIELDS) {
    const rule = AuthorityAdoptRules.ruleFor(field);
    const isKnownKind = typeof rule === 'string' && VALID_NON_EXEMPT_RULES.has(rule);
    const isDocumentedExemption = AuthorityAdoptRules.isExemptRule(rule);
    assert.ok(
      isKnownKind || isDocumentedExemption,
      `field "${field}" has an unrecognized rule shape: ${JSON.stringify(rule)}`,
    );
  }
});

// Every COMPARED_FIELDS entry resolves to a real (non-exempt) rule, so a divergence naming a
// leaseOwner or measurement shape logs reconcilable=true.
test('no COMPARED_FIELDS entry is currently exempt', () => {
  for (const field of COMPARED_FIELDS) {
    assert.equal(
      AuthorityAdoptRules.isFieldReconcilable(field), true,
      `field "${field}" is exempt -- a divergence naming it can never be reconcilable`,
    );
  }
});

test('isReconcilable: a clean report (no fields) is trivially reconcilable', () => {
  assert.equal(AuthorityAdoptRules.isReconcilable([]), true);
});

test('isReconcilable: every COMPARED_FIELDS shape together is reconcilable', () => {
  assert.equal(AuthorityAdoptRules.isReconcilable(COMPARED_FIELDS.slice()), true);
});

// A field NOT in COMPARED_FIELDS and NOT in ADOPT_RULES must never be silently treated as
// reconcilable -- this is what proves the completeness contract is load-bearing, not decorative.
test('an unrecognized field is never reconcilable', () => {
  assert.equal(AuthorityAdoptRules.isFieldReconcilable('some-future-field-nobody-mapped'), false);
  assert.equal(AuthorityAdoptRules.isReconcilable(['some-future-field-nobody-mapped']), false);
});

// RED-PROOF: to confirm the contract is load-bearing, temporarily add a fake field (e.g.
// 'zzzUnmappedField') to lib/terminal-authority-divergence.js's COMPARED_FIELDS. Running this file
// then fails 'every COMPARED_FIELDS entry has an ADOPT_RULES entry' with 'field "zzzUnmappedField"
// from COMPARED_FIELDS has no adopt rule at all'; revert the edit afterwards. Kept as a note rather
// than live code so this suite doesn't permanently carry a fake field.
