'use strict';
// lib/landing/publication-hooks.js — SYMBOLIC reference-transaction rows (git >= 2.46).
//
// githooks(5), "reference-transaction": "For symbolic reference updates the <old_value> and
// <new-value> fields could denote references instead of objects. A reference will be denoted with a
// ref: prefix, like ref:<ref-target>." git grew those rows in 2.46, so an ordinary
// `git checkout -b <branch>` now presents `<zero-oid> ref:refs/heads/<branch> HEAD` to the hook.
//
// parseRefInput must accept a symbolic field: a row can carry `<zero-oid> ref:refs/heads/<branch> HEAD`
// and the guard must not refuse it for lacking an object id. The end-to-end proof is
// tests-integration/landing-ref-guard.test.js ("a real ref update is authorized by the exact control,
// journal intent and lease"); the cases here pin the parse SHAPE and the DECISION each consumer of a
// parsed row makes, which the integration case cannot see.
//
// DECISION (the change notes are silent on symbolic rows, so the guard's own purpose decides — it
// fences the refs the control protects, and it is not a general ref police):
//   * a symbolic row naming a ref the guard does not protect (HEAD, any other branch) passes through
//     untouched: no control read, no lease, no journal. The v1 path filters rows by the target ref and
//     the v2 path filters them through integrationHookPolicy.protectedRefs(control);
//   * a symbolic row that would turn a PROTECTED ref into a symref is refused with
//     `publication_request_invalid` — the code both policy modules already answer an update that names
//     no commit with (publication-policy-v2.js: "main update carries no valid commit id"). It is not
//     `hook_input_invalid`: the input is well-formed, the update is simply never authorized.

const { test, describe } = require('node:test');
const assert = require('node:assert');

const { handleReferenceTransaction, parseRefInput } = require('../lib/landing/publication-hooks');

const hex = (ch, n = 40) => ch.repeat(n);
const ZERO = hex('0');
const TARGET = 'refs/heads/main';
const VALIDATED = 'refs/heads/validated/main';
const TOKEN = hex('c', 64);

// A v1 (legacy wrapper) control, and the same record enrolled at v2 — exactly the key sets
// lib/landing/publication-policy.js validates (ControlV2 = the v1 keys plus `integration`).
const OC = {
  contract: 1, controlVersion: 1, revision: 1, installationId: 'box-a', publisherId: 'box-a',
  target: 'main', remote: 'origin', remoteUrl: '/tmp/origin.git', remoteBranch: 'main',
  activeEpochId: null, publication: 'open', owner: null, reason: null, promotion: null,
};
const V2 = {
  ...OC,
  controlVersion: 2,
  integration: {
    mode: 'optimistic-main',
    ref: TARGET,
    validatedRef: VALIDATED,
    generation: 1,
    intentId: null,
    expectedFrom: null,
    expectedTo: null,
  },
};

const code = (c) => (err) => !!err && err.code === c;
const refArgs = (extra = {}) => ({ phase: 'prepared', targetRef: TARGET, env: { LAND_TOKEN: TOKEN }, ...extra });

// The real shape git 2.52 hands the hook for `git checkout -qb side`, captured from a scratch repo:
// a zero old value, a symbolic new value, and HEAD as the ref.
const CHECKOUT_ROW = `${ZERO} ref:refs/heads/side HEAD`;

describe('publication hooks — symbolic reference rows', () => {
  test('parses ref: in the new value, in the old value and in both', () => {
    assert.deepStrictEqual(parseRefInput(CHECKOUT_ROW), [
      { oldOid: ZERO, newOid: null, oldTarget: null, newTarget: 'refs/heads/side', ref: 'HEAD', symbolic: true },
    ], 'the row git sends for `git checkout -b` is a symbolic row, not a malformed oid');

    assert.deepStrictEqual(parseRefInput(`ref:refs/heads/main ${hex('2')} ${TARGET}`), [
      { oldOid: null, newOid: hex('2'), oldTarget: 'refs/heads/main', newTarget: null, ref: TARGET, symbolic: true },
    ], 'an old value may be the ref that is being retargeted');

    assert.deepStrictEqual(parseRefInput(`ref:refs/heads/a ref:refs/heads/b refs/heads/alias`), [
      { oldOid: null, newOid: null, oldTarget: 'refs/heads/a', newTarget: 'refs/heads/b', ref: 'refs/heads/alias', symbolic: true },
    ], 'both sides may be refs (a symref-to-symref transaction)');
  });

  test('keeps an oid/oid row exactly as it was, and still enforces one width for two objects', () => {
    // Byte-for-byte the v1 shape: deepStrictEqual would fail on an added `symbolic`/`*Target` key, so
    // this case is the pin that a non-symbolic row gained nothing.
    assert.deepStrictEqual(parseRefInput(`${ZERO} ${hex('d')} ${TARGET}\n${hex('e', 64)} ${hex('0', 64)} refs/tags/v1`), [
      { oldOid: ZERO, newOid: hex('d'), ref: TARGET },
      { oldOid: hex('e', 64), newOid: hex('0', 64), ref: 'refs/tags/v1' },
    ]);
    assert.throws(() => parseRefInput(`${ZERO} ${hex('d', 64)} ${TARGET}`), code('hook_input_invalid'), 'a 40/64 mix on one row is still refused');
  });

  test('parses a mixed oid/ref row, where the same-width rule cannot apply', () => {
    assert.deepStrictEqual(parseRefInput(`${hex('1', 64)} ref:refs/heads/side ${TARGET}`), [
      { oldOid: hex('1', 64), newOid: null, oldTarget: null, newTarget: 'refs/heads/side', ref: TARGET, symbolic: true },
    ], 'a 64-wide oid beside a symbolic value is not a width mismatch: the symbolic side has no width');
    assert.deepStrictEqual(parseRefInput(`ref:refs/heads/side\t${hex('2')}\tHEAD`), [
      { oldOid: null, newOid: hex('2'), oldTarget: 'refs/heads/side', newTarget: null, ref: 'HEAD', symbolic: true },
    ], 'tab separators behave as before');
  });

  test('still rejects garbage: a bare ref:, a ref target carrying a colon, and every bad oid', () => {
    for (const bad of [
      `${ZERO} ref: ${TARGET}`,                 // empty target
      `${ZERO} ref:refs/heads/a:b ${TARGET}`,   // ':' is forbidden in a ref name
      `ref:refs/heads/a:b ${ZERO} ${TARGET}`,   // ... on the old side too
      `${ZERO} ref refs/heads/a ${TARGET}`,     // a missing prefix is not a value
      `${ZERO} refrefs/heads/a ${TARGET}`,      // ... nor is a mangled one
      `${ZERO}\u0000 ${hex('d')} ${TARGET}`,    // a NUL inside the value
      `${ZERO} ${hex('d').toUpperCase()} ${TARGET}`,
      `${ZERO} ${hex('d').slice(1)} ${TARGET}`,
      `${ZERO} ${hex('d')}`,
    ]) {
      assert.throws(() => parseRefInput(bad), code('hook_input_invalid'), bad);
    }
  });
});

describe('publication hooks — symbolic rows against the fence', () => {
  // Every consumer of a parsed row goes through one of these two entry points: the legacy wrapper
  // path (hookVersion undefined) and the installed v2 wrapper path (hookVersion 2).
  const blindDeps = () => ({ readControl: () => { throw new Error('the control must not be read for a ref the guard does not protect'); } });

  test('v1 legacy: a symref row on an unprotected ref passes through without reading the control', () => {
    assert.deepStrictEqual(
      handleReferenceTransaction('/root', refArgs({ input: CHECKOUT_ROW }), blindDeps()),
      { protected: false },
      'HEAD is not the fenced ref: the branch switch proceeds',
    );
    assert.deepStrictEqual(
      handleReferenceTransaction('/root', refArgs({ input: `${ZERO} ref:refs/heads/side refs/heads/topic` }), blindDeps()),
      { protected: false },
    );
  });

  test('v1 legacy: a symref retarget of the protected branch is refused before any state is read', () => {
    const reads = [];
    const deps = { readControl: () => { reads.push('control'); return OC; }, readLease: () => { reads.push('lease'); return null; } };
    // `git symbolic-ref refs/heads/main refs/heads/side` — the guarded branch would stop being a
    // commit ref, so no lease token, intent or held certificate could ever name its content.
    assert.throws(
      () => handleReferenceTransaction('/root', refArgs({ input: `${ZERO} ref:refs/heads/side ${TARGET}` }), deps),
      code('publication_request_invalid'),
    );
    assert.throws(
      () => handleReferenceTransaction('/root', refArgs({ input: `ref:refs/heads/side ${ZERO} ${TARGET}` }), deps),
      code('publication_request_invalid'),
      'the old side being symbolic does not make it a movement',
    );
    assert.deepStrictEqual(reads, [], 'the refusal happens before the control or the lease is read');
  });

  test('v2: HEAD passes through, a protected ref is refused, and no oid is ever resolved for either', () => {
    const resolved = [];
    const deps = { readControl: () => V2, readLease: () => ({ token: TOKEN, pid: 991 }), kill: () => {} };
    const args = (input) => refArgs({ input, hookVersion: 2, resolveOid: (ref) => { resolved.push(ref); return hex('1'); } });

    assert.deepStrictEqual(handleReferenceTransaction('/root', args(CHECKOUT_ROW), deps), { protected: false });
    assert.deepStrictEqual(
      handleReferenceTransaction('/root', args(`${ZERO} ref:refs/heads/side refs/heads/topic`), deps),
      { protected: false },
      'an unprotected branch is not the v2 control\'s business either',
    );

    for (const ref of [TARGET, VALIDATED]) {
      assert.throws(
        () => handleReferenceTransaction('/root', args(`${ZERO} ref:refs/heads/side ${ref}`), deps),
        code('publication_request_invalid'),
        `${ref} is protected`,
      );
    }
    assert.deepStrictEqual(resolved, [], 'a symbolic row never resolves an oid, and never reaches the planner');
  });
});
