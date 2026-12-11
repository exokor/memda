'use strict';
// @test-inputs: ../tools/test-admission-policy.js
// The admission lint of a merge-first train ALWAYS gets a slot. Without a role exception the lint's
// `role === 'admission-lint'` broker row can wait out its 120 s admission clock behind protected
// verifier/landing rows, so the lint never runs and the train lands with "ctm-lint, memda-lint,
// oss-lint did not finish -- landing; the verifier covers it", while the verifier's full gate runs
// much longer. The fix is one role exception in the pure policy, behind
// `admissionLintFirstEnabled` (default ON in source, LAND_ADMISSION_LINT_FIRST=0 restores
// the previous ranking exactly):
// * A verifier row and an admission-lint row both REQUESTED and fitting: the lint is chosen.
// * With no admission-lint row, the verifier still outranks every row (R-B unchanged).
// * LAND_ADMISSION_LINT_FIRST=0 restores R-B exactly.
// * Meta over 20 waiting verifier rows: the lint is admitted at the first free slot that
// fits it, and a lint that does not fit YET is still selected so freed capacity accumulates for it.
//
// Tier: unit. This file spawns nothing (no child_process, no server); every case is a pure call to
// selectRequest, so it takes no host slot beyond the runner's own wrapper.

const assert = require('node:assert/strict');
const test = require('node:test');

const { selectRequest, admissionLintFirstEnabled, brokerPriorityEnabled } = require('../tools/test-admission-policy');

// Mirrors what the broker writes on a queue row (tools/test-slot-broker/init/02.js#_claimDir): every
// row carries `role` (an explicit null for a session), and only a background tenant carries
// `background: true`. `resource` is one CPU vector unless a case says otherwise.
const row = (spec) => ({
  id: spec.id, ticket: spec.ticket, state: 'REQUESTED', tenantId: spec.tenantId || spec.id,
  role: spec.role === undefined ? null : spec.role, background: spec.background,
  protected: !!spec.protected, resource: spec.resource || { cpuSlots: 1, memoryBytes: 10 },
  bypasses: 0, bypassAllowance: 1,
});

// The same selection the broker performs, with capacity wide open unless `extra` narrows it.
const select = (requests, extra = {}) => selectRequest({
  requests, allocations: {}, limits: { cpuSlots: 15, memoryBytes: 1_000 }, fits: () => true, ...extra,
})?.id ?? null;

// Every switch is read from the environment on every call, so each case saves and restores its own
// values here -- never at module scope, where a sibling file in the same process would inherit them.
function withEnv(vars, fn) {
  const saved = {};
  for (const [name, value] of Object.entries(vars)) {
    saved[name] = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
    if (value === null) delete process.env[name]; else process.env[name] = value;
  }
  try {
    return fn();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === null) delete process.env[name]; else process.env[name] = value;
    }
  }
}

// ================================================================================================
// The switch and its source default (the same shape as brokerPriorityEnabled)
// ================================================================================================

test('admissionLintFirstEnabled is ON in source, only the literal "0" turns it off', () => {
  assert.equal(admissionLintFirstEnabled({}), true, 'an empty env is ON');
  assert.equal(admissionLintFirstEnabled(undefined), true, 'no env at all is ON');
  assert.equal(admissionLintFirstEnabled({ LAND_ADMISSION_LINT_FIRST: '1' }), true);
  assert.equal(admissionLintFirstEnabled({ LAND_ADMISSION_LINT_FIRST: 'true' }), true, 'any value other than the literal 0 is ON');
  assert.equal(admissionLintFirstEnabled({ LAND_ADMISSION_LINT_FIRST: '0' }), false, 'only the literal "0" turns it off');
 // and it is independent of the broker-priority switch
  assert.equal(brokerPriorityEnabled({}), true);
});

// ================================================================================================
// Policy selection with an admission-lint row and a verifier row
// ================================================================================================

test('verifier and admission-lint both REQUESTED and fitting -> the admission-lint row is selected', () => {
 // The lint's ticket is the YOUNGER one, so only the exception below can put it first.
  const verifier = row({ id: 'v', ticket: 1, role: 'verifier' });
  const lint = row({ id: 'lint', ticket: 9, role: 'admission-lint' });
  assert.equal(select([verifier, lint]), 'lint', 'the lint is admitted ahead of a waiting verifier');
  assert.equal(select([lint, verifier]), 'lint', 'request-list order does not matter');
});

test('with no admission-lint row, the verifier still outranks a landing row and a session row (R-B)', () => {
  const verifier = row({ id: 'v', ticket: 9, role: 'verifier' });
  const landing = row({ id: 'landing', ticket: 1, role: 'landing' });
  const session = row({ id: 'session', ticket: 0 });
  assert.equal(select([landing, verifier]), 'v', 'the verifier outranks a landing row');
  assert.equal(select([session, verifier]), 'v', 'and a session row');
  assert.equal(select([landing, session, verifier]), 'v', 'and both at once');
});

test("LAND_ADMISSION_LINT_FIRST='0' restores R-B -- the verifier outranks the admission-lint row", () => {
  withEnv({ LAND_ADMISSION_LINT_FIRST: '0' }, () => {
    assert.equal(admissionLintFirstEnabled(), false, 'the kill switch');
    const verifier = row({ id: 'v', ticket: 9, role: 'verifier' });
    const lint = row({ id: 'lint', ticket: 1, role: 'admission-lint' });
    assert.equal(select([lint, verifier]), 'v', 'with the exception off, R-B is exactly what it was');
    assert.equal(select([verifier, lint]), 'v');
  });
  withEnv({ LAND_ADMISSION_LINT_FIRST: '1' }, () => {
    assert.equal(admissionLintFirstEnabled(), true, 'any non-"0" value is ON');
    const verifier = row({ id: 'v', ticket: 9, role: 'verifier' });
    const lint = row({ id: 'lint', ticket: 1, role: 'admission-lint' });
    assert.equal(select([lint, verifier]), 'lint');
  });
});

test("LAND_BROKER_PRIORITY='0' restores the older order, the exception included", () => {
 // The exception is gated on the priority switch: with priority off there is no verifier rule to except
 // from, and the landing pool ranks every landing row by the unchanged byServiceOrder (older ticket).
  const requests = [
    row({ id: 'train', ticket: 1, role: 'train' }),
    row({ id: 'lint', ticket: 5, role: 'admission-lint' }),
    row({ id: 'v', ticket: 9, role: 'verifier' }),
  ];
  withEnv({ LAND_BROKER_PRIORITY: '0' }, () => {
    assert.equal(admissionLintFirstEnabled(), true, 'the flag itself is untouched by the priority switch');
    assert.equal(select(requests), 'train', 'byServiceOrder: the oldest landing ticket wins');
  });
  withEnv({ LAND_BROKER_PRIORITY: '1' }, () => {
    assert.equal(select(requests), 'lint', 'priority on: the exception puts the lint ahead of the verifier');
  });
});

// ================================================================================================
// meta: the lint is admitted at the first free slot that fits it, and never blocks the host
// ================================================================================================

test('meta: one admission-lint row behind 20 waiting verifier rows is admitted at the first free slot that fits it', () => {
  const verifiers = Array.from({ length: 20 }, (_, i) => row({ id: `v${i}`, ticket: i, role: 'verifier' }));
  const lint = row({ id: 'lint', ticket: 1000, role: 'admission-lint' });
  const requests = [...verifiers, lint];

 // All vectors need one slot: the lint is chosen at the very first free slot, ahead of all 20 waiting
 // verifiers, however young its ticket is.
  assert.equal(select(requests, { fits: () => true }), 'lint');

 // A lint vector that needs two slots. As capacity frees one slot at a time the lint does NOT fit
 // while only one is free, but it stays SELECTED (lead review): the freed slot is reserved for it
 // instead of going to a verifier, so its 120 s admission clock cannot run out behind 20 verifiers.
 // `eligible` is passed separately, as the broker does (tools/test-slot-broker/init/02.js:1172).
  const needs = (free) => (item) => free >= (item.role === 'admission-lint' ? 2 : 1);
  assert.equal(select(requests, { fits: needs(0), eligible: () => true }), 'lint', 'no slot free: the lint is the selected head (it waits for capacity)');
  assert.equal(select(requests, { fits: needs(1), eligible: () => true }), 'lint', 'one slot free: the slot is reserved for the lint, not given to a verifier');
  assert.equal(select(requests, { fits: needs(2), eligible: () => true }), 'lint', 'two slots free: the lint is admitted first');
});

test('meta: a NON-fitting lint head reserves capacity ahead of the rest of the landing pool', () => {
 // The lint's vector needs 2 slots and only 1 is free. It stays the selected head so capacity
 // accumulates for it (bounded by one lint run, p90 251 s); the landing row behind it waits.
  const lint = row({ id: 'lint', ticket: 1, role: 'admission-lint', protected: true, resource: { cpuSlots: 2, memoryBytes: 10 } });
  const other = row({ id: 'other', ticket: 2, role: 'landing', protected: true, resource: { cpuSlots: 1, memoryBytes: 10 } });
  const fits = (item) => item.resource.cpuSlots <= 1;
  assert.equal(select([lint, other], { fits, eligible: () => true }), 'lint', 'the non-fitting lint is selected and reserves the freed slot');
});
