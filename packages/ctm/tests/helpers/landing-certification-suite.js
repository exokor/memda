'use strict';
// Pure certification-layer suite.
// The "selector cap" row's unit-tier home. Registered from
// tests/landing-stop.test.js, which carries only the require and the call, so the entry keeps its
// file-size headroom and this group owns its own cases.
//
// Every case drives the REAL production API — lib/landing/certification.js — with in-memory synthetic
// final records and an INJECTED synchronous reader. No filesystem, no clock, no child process, no
// network: the module is pure, so a case is a call. Records are digested with the module's own
// canonical rule (certificateDigest — canonical content excluding `digest`) rather than a copy of it,
// so no fixture re-implements a rule the module already owns.

const { describe, test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const {
  CertificationError,
  validatePolicy,
  policyDigest,
  toolchainDigest,
  validateCandidate,
  buildCertificate,
  verifyCertificate,
  certificateDigest,
} = require('../../lib/landing/certification');

// Fixture values are REAL SHA-256 digests OF A LABEL, never repeated characters: a repeated letter is
// not lowercase hex ('g'.repeat(64) is refused by validatePolicy), so a "normal" fixture built that way
// would be refused before any case reached its assertion. Every value below is valid, deterministic and
// distinct per label; the few INTENTIONALLY malformed values are built explicitly at their own case.
function digest(label) {
  return crypto.createHash('sha256').update(label, 'utf8').digest('hex');
}

// A non-zero 40-character OID, for the 40-character object format.
function oid(label) {
  return digest(label).slice(0, 40);
}

// A non-zero 64-character OID, for the SHA-256 object format.
function wideOid(label) {
  return digest(label);
}

const recordPath = (id) => `/evidence/${id}/final.json`;

// A refusal is asserted by CODE, never by message: the code is the contract a caller switches on.
function refuses(code, run) {
  assert.throws(run, (error) => {
    assert.ok(error instanceof CertificationError, `expected a CertificationError, got ${error && error.name}: ${error && error.message}`);
    assert.strictEqual(error.code, code);
    return true;
  });
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

// A tampered record is RE-DIGESTED, so a case reaches the field it means to test instead of stopping at
// the (also correct) digest refusal. The deliberate non-re-digested case is its own test below.
function redigest(record) {
  record.digest = certificateDigest(record);
  return record;
}

// --- fixtures ------------------------------------------------------------------------------------

// The three source hashes are derived from the profile id, so two profiles are always distinct in
// exactly the fields that identify their toolchain.
function profile(overrides = {}) {
  const id = overrides.id || 'linux-x64';
  return {
    id,
    platform: 'linux',
    arch: 'x64',
    nodeVersion: 'v25.2.1',
    gateSha256: digest(`gate:${id}`),
    summarySha256: digest(`summary:${id}`),
    plannerSha256: digest(`planner:${id}`),
    requiredPhases: ['root-selected', 'unit'],
    allowedFileVerdicts: ['PASS', 'CACHED'],
    ...overrides,
  };
}

// Two DISTINCT platform profiles: the positive case ("two distinct platform profiles => one
// certificate"), and the reason profiles, receipts and producer identities are matched one-to-one
// rather than counted.
function twoProfilePolicy(overrides = {}) {
  return {
    contract: 1,
    profiles: [
      profile(),
      profile({ id: 'darwin-arm64', platform: 'darwin', arch: 'arm64' }),
    ],
    ...overrides,
  };
}

function accounting(overrides = {}) {
  return {
    contract: 2,
    unit: 'logical-file',
    required: 3,
    covered: 3,
    missing: 0,
    byVerdict: { PASS: 3, FAIL: 0, FLAKY: 0, QUARANTINED: 0, SKIPPED: 0, CANCELLED: 0, CACHED: 0, INCONCLUSIVE: 0 },
    cacheDecisions: { hits: 1, misses: 2 },
    evidence: 'validated',
    ...overrides,
  };
}

// requiredFiles == coveredFiles == 3, with `count` files in one named verdict and the rest PASS.
function coverageWith(verdictName, count) {
  const byVerdict = { PASS: 3 - count, FAIL: 0, FLAKY: 0, QUARANTINED: 0, SKIPPED: 0, CANCELLED: 0, CACHED: 0, INCONCLUSIVE: 0 };
  byVerdict[verdictName] = count;
  return { requiredFiles: 3, coveredFiles: 3, missingFiles: 0, accounting: accounting({ byVerdict }) };
}

function producerOf(profileValue) {
  return {
    nodeVersion: profileValue.nodeVersion,
    platform: profileValue.platform,
    arch: profileValue.arch,
    gateSha256: profileValue.gateSha256,
    summarySha256: profileValue.summarySha256,
    plannerSha256: profileValue.plannerSha256,
  };
}

function phase(name) {
  // The same command bytes three times: what ran is what was resolved (`default` differs only for an
  // overridden occurrence, which is never certifiable).
  return {
    name,
    status: 0,
    seconds: 12,
    occurrences: [{
      verdict: 'PASS',
      resolvedCommandSha256: digest(`command:${name}`),
      defaultCommandSha256: digest(`command:${name}`),
      executedCommandSha256: digest(`command:${name}`),
      overridden: false,
    }],
  };
}

// A synthetic durable final record in the exact shape tools/test-gate-final-receipt.js publishes. The
// digest is computed with the module's own canonical rule AFTER the overrides are applied, so an
// override produces a genuinely re-digested record unless a case deliberately re-tampers it.
function recordFor(policyValue, candidateValue, profileIndex, overrides = {}) {
  const profileValue = policyValue.profiles[profileIndex];
  const record = {
    contract: 1,
    kind: 'gate-final',
    runId: `run-${profileValue.id}`,
    oid: candidateValue.oid,
    tree: candidateValue.tree,
    mode: 'baseline',
    planPath: '/evidence/plan.json',
    planDigest: candidateValue.planDigest,
    coveragePath: `/evidence/${profileValue.id}/coverage.json`,
    coverageDigest: digest(`coverage:${profileValue.id}`),
    coverage: { requiredFiles: 3, coveredFiles: 3, missingFiles: 0, accounting: accounting() },
    phases: profileValue.requiredPhases.map((name) => phase(name)),
    producer: producerOf(profileValue),
    verdict: 'PASS',
    ...overrides,
  };
  record.digest = certificateDigest(record);
  return record;
}

function candidateFor(policyValue, overrides = {}) {
  return {
    contract: 1,
    id: 'cand-1',
    generation: 1,
    baseCertifiedOid: null,
    oid: oid('commit:cand-1'),
    tree: oid('tree:cand-1'),
    policyDigest: policyDigest(policyValue),
    toolchainDigest: toolchainDigest(policyValue),
    planDigest: digest('plan:cand-1'),
    requiredProfiles: policyValue.profiles.map((entry) => entry.id),
    jobPins: [{ jobId: 'job-1', tip: oid('tip:job-1') }],
    debtBatchIds: ['b-debt-1'],
    engineRevision: 'engine-rev-1',
    runIds: policyValue.profiles.map((entry) => `run-${entry.id}`),
    state: 'running',
    ...overrides,
  };
}

// A complete, valid world: policy + frozen candidate + one record per profile + the proofs + the
// injected reader. `deps.readFinalReceipt` is the ONLY way bytes enter, which is why it is required.
function world(options = {}) {
  const policyValue = options.policy || twoProfilePolicy();
  const candidateValue = options.candidate || candidateFor(policyValue);
  const records = {};
  policyValue.profiles.forEach((profileValue, index) => {
    const base = recordFor(policyValue, candidateValue, index);
    records[recordPath(profileValue.id)] = options.record ? options.record(profileValue, base, index) : base;
  });
  const proofs = options.proofs || policyValue.profiles.map((profileValue) => ({
    id: profileValue.id,
    path: recordPath(profileValue.id),
    receiptDigest: records[recordPath(profileValue.id)].digest,
  }));
  const readFinalReceipt = options.readFinalReceipt || ((target) => {
    if (!Object.prototype.hasOwnProperty.call(records, target)) {
      const error = new Error(`no record at ${target}`);
      error.code = 'receipt-missing';
      throw error;
    }
    return records[target];
  });
  return { policy: policyValue, candidate: candidateValue, records, proofs, deps: { readFinalReceipt } };
}

// One world whose FIRST profile's receipt is tampered with; the second profile stays valid, so a
// refusal is always attributable to the tamper and never to a missing proof.
function buildTampered(tamper, policyOverride) {
  const worldValue = world({
    policy: policyOverride,
    record: (profileValue, base, index) => (index === 0 ? tamper(base) : base),
  });
  return buildCertificate(worldValue.candidate, worldValue.policy, worldValue.proofs, worldValue.deps);
}

function registerLandingCertificationSuite() {
  describe('certification: the target policy', () => {
    test('a two-profile policy validates in place — no normalization, no added defaults', () => {
      const policyValue = twoProfilePolicy();
      const snapshot = clone(policyValue);
      assert.strictEqual(validatePolicy(policyValue), policyValue, 'validation returns the same value');
      assert.deepStrictEqual(clone(policyValue), snapshot, 'the policy is not mutated');
    });

    test('exact schema: contract, top-level keys and every profile key are required', () => {
      refuses('policy-shape', () => validatePolicy({ profiles: [profile()] }));
      refuses('policy-contract', () => validatePolicy(twoProfilePolicy({ contract: 2 })));
      refuses('policy-shape', () => validatePolicy(twoProfilePolicy({ revision: 1 })));
      const missingPhases = clone(twoProfilePolicy());
      delete missingPhases.profiles[0].requiredPhases;
      refuses('policy-profile-shape', () => validatePolicy(missingPhases));
      const missingVerdicts = clone(twoProfilePolicy());
      delete missingVerdicts.profiles[1].allowedFileVerdicts;
      refuses('policy-profile-shape', () => validatePolicy(missingVerdicts));
    });

    test('profiles are non-empty and their ids are unique safe ids', () => {
      refuses('policy-profiles', () => validatePolicy(twoProfilePolicy({ profiles: [] })));
      refuses('policy-profile-duplicate', () => validatePolicy(twoProfilePolicy({ profiles: [profile(), profile()] })));
      for (const bad of ['a/b', 'a\\b', '..', 'up..down', 'with\u0007control', 'x'.repeat(129), '']) {
        refuses('policy-profile-id', () => validatePolicy(twoProfilePolicy({ profiles: [profile({ id: bad })] })));
      }
    });

    test('platform, arch and nodeVersion are non-empty control-free strings', () => {
      for (const key of ['platform', 'arch', 'nodeVersion']) {
        refuses('policy-profile-text', () => validatePolicy(twoProfilePolicy({ profiles: [profile({ [key]: '' })] })));
        refuses('policy-profile-text', () => validatePolicy(twoProfilePolicy({ profiles: [profile({ [key]: 'a\u001fb' })] })));
      }
    });

    test('source hashes are exactly 64 lowercase hex characters', () => {
      for (const key of ['gateSha256', 'summarySha256', 'plannerSha256']) {
        refuses('policy-profile-hash', () => validatePolicy(twoProfilePolicy({ profiles: [profile({ [key]: digest(key).toUpperCase() })] })));
        refuses('policy-profile-hash', () => validatePolicy(twoProfilePolicy({ profiles: [profile({ [key]: null })] })));
      }
    });

    test('requiredPhases is non-empty, unique and named by the phase-name rule', () => {
      refuses('policy-phases', () => validatePolicy(twoProfilePolicy({ profiles: [profile({ requiredPhases: [] })] })));
      refuses('policy-phase-duplicate', () => validatePolicy(twoProfilePolicy({ profiles: [profile({ requiredPhases: ['unit', 'unit'] })] })));
      refuses('policy-phase-name', () => validatePolicy(twoProfilePolicy({ profiles: [profile({ requiredPhases: ['-unit'] })] })));
      refuses('policy-phase-name', () => validatePolicy(twoProfilePolicy({ profiles: [profile({ requiredPhases: ['a b'] })] })));
      refuses('policy-phase-name', () => validatePolicy(twoProfilePolicy({ profiles: [profile({ requiredPhases: ['x'.repeat(65)] })] })));
    });

    test('allowedFileVerdicts is non-empty, unique, and never FAIL, CANCELLED or INCONCLUSIVE', () => {
      refuses('policy-verdicts', () => validatePolicy(twoProfilePolicy({ profiles: [profile({ allowedFileVerdicts: [] })] })));
      refuses('policy-verdict-duplicate', () => validatePolicy(twoProfilePolicy({ profiles: [profile({ allowedFileVerdicts: ['PASS', 'PASS'] })] })));
      for (const never of ['FAIL', 'CANCELLED', 'INCONCLUSIVE', 'UNKNOWN', 'pass']) {
        refuses('policy-verdict-unpermitted', () => validatePolicy(twoProfilePolicy({ profiles: [profile({ allowedFileVerdicts: ['PASS', never] })] })));
      }
    });

    test('policyDigest binds the whole canonical policy; toolchainDigest binds only the toolchain', () => {
      const policyValue = twoProfilePolicy();
      const reordered = { ...policyValue, profiles: [policyValue.profiles[1], policyValue.profiles[0]] };
      assert.notStrictEqual(policyDigest(reordered), policyDigest(policyValue), 'profile order is part of the policy bytes');
      assert.strictEqual(toolchainDigest(reordered), toolchainDigest(policyValue), 'the toolchain is normalized by profile id');
      const rephased = clone(policyValue);
      rephased.profiles[0].requiredPhases.push('lint');
      assert.notStrictEqual(policyDigest(rephased), policyDigest(policyValue));
      assert.strictEqual(toolchainDigest(rephased), toolchainDigest(policyValue), 'phases are policy, not toolchain');
      const reinvented = clone(policyValue);
      reinvented.profiles[1].allowedFileVerdicts.push('SKIPPED');
      assert.notStrictEqual(policyDigest(reinvented), policyDigest(policyValue));
      assert.strictEqual(toolchainDigest(reinvented), toolchainDigest(policyValue), 'permitted verdicts are policy, not toolchain');
      const reversioned = clone(policyValue);
      reversioned.profiles[0].nodeVersion = 'v25.9.9';
      assert.notStrictEqual(toolchainDigest(reversioned), toolchainDigest(policyValue), 'the node version is toolchain identity');
      const regated = clone(policyValue);
      regated.profiles[0].gateSha256 = digest('gate:regated');
      assert.notStrictEqual(policyDigest(regated), policyDigest(policyValue), 'the gate source bytes are bound by the POLICY digest');
      assert.strictEqual(toolchainDigest(regated), toolchainDigest(policyValue), 'the toolchain digest makes no claim about the gate bytes it ran');
    });

    test('the digests are key-order independent (canonical JSON sorts recursively)', () => {
      const policyValue = twoProfilePolicy();
      const permuted = clone(policyValue);
      const first = permuted.profiles[0];
      permuted.profiles[0] = {
        allowedFileVerdicts: first.allowedFileVerdicts,
        arch: first.arch,
        requiredPhases: first.requiredPhases,
        plannerSha256: first.plannerSha256,
        summarySha256: first.summarySha256,
        platform: first.platform,
        nodeVersion: first.nodeVersion,
        id: first.id,
        gateSha256: first.gateSha256,
      };
      assert.notDeepStrictEqual(Object.keys(permuted.profiles[0]), Object.keys(first));
      assert.strictEqual(policyDigest(permuted), policyDigest(policyValue));
      assert.strictEqual(toolchainDigest(permuted), toolchainDigest(policyValue));
    });
  });

  describe('certification: the immutable candidate', () => {
    test('a frozen candidate validates in place and is never transitioned', () => {
      const policyValue = twoProfilePolicy();
      const candidateValue = candidateFor(policyValue);
      const snapshot = clone(candidateValue);
      assert.strictEqual(validateCandidate(candidateValue), candidateValue);
      assert.deepStrictEqual(clone(candidateValue), snapshot);
      assert.strictEqual(candidateValue.state, 'running');
    });

    test('exact schema and identity rules: contract, id, generation, oid/tree width', () => {
      const policyValue = twoProfilePolicy();
      const build = (overrides) => candidateFor(policyValue, overrides);
      refuses('candidate-shape', () => validateCandidate(build({ extra: true })));
      refuses('candidate-contract', () => validateCandidate(build({ contract: 2 })));
      refuses('candidate-id', () => validateCandidate(build({ id: '../cand' })));
      refuses('candidate-generation', () => validateCandidate(build({ generation: 0 })));
      refuses('candidate-generation', () => validateCandidate(build({ generation: 1.5 })));
      refuses('candidate-oid', () => validateCandidate(build({ oid: '0'.repeat(40) })));
      refuses('candidate-oid', () => validateCandidate(build({ oid: oid('commit:other').toUpperCase() })));
      refuses('candidate-tree', () => validateCandidate(build({ tree: null })));
      refuses('candidate-width', () => validateCandidate(build({ tree: wideOid('tree:other') })));
      refuses('candidate-base', () => validateCandidate(build({ baseCertifiedOid: 'not-an-oid' })));
      refuses('candidate-width', () => validateCandidate(build({ baseCertifiedOid: wideOid('base:other') })));
      refuses('candidate-digest', () => validateCandidate(build({ planDigest: digest('plan:other').toUpperCase() })));
    });

    test('ids, pins and runs are non-empty, unique and safe; debt may be empty but never unsafe or repeated', () => {
      const policyValue = twoProfilePolicy();
      const build = (overrides) => candidateFor(policyValue, overrides);
      refuses('candidate-required-profiles', () => validateCandidate(build({ requiredProfiles: [] })));
      refuses('candidate-required-profiles', () => validateCandidate(build({ requiredProfiles: ['linux-x64', 'linux-x64'] })));
      refuses('candidate-run-ids', () => validateCandidate(build({ runIds: [] })));
      refuses('candidate-run-ids', () => validateCandidate(build({ runIds: ['run-1', 'run-1'] })));
      refuses('candidate-debt-batches', () => validateCandidate(build({ debtBatchIds: ['b/1'] })));
      refuses('candidate-debt-batches', () => validateCandidate(build({ debtBatchIds: ['b-1', 'b-1'] })));
      // Debt-FREE is a valid qualification — the debt cap is a ceiling, not a quota — and every
      // id a candidate does carry is still required to be safe and unique.
      const debtFree = build({ debtBatchIds: [] });
      assert.strictEqual(validateCandidate(debtFree), debtFree);
      assert.deepStrictEqual(debtFree.debtBatchIds, []);
      refuses('candidate-job-pins', () => validateCandidate(build({ jobPins: [] })));
      refuses('candidate-job-pin-shape', () => validateCandidate(build({ jobPins: [{ jobId: 'job-1' }] })));
      refuses('candidate-job-pin-duplicate', () => validateCandidate(build({ jobPins: [{ jobId: 'job-1', tip: oid('tip:job-1') }, { jobId: 'job-1', tip: oid('tip:job-2') }] })));
      refuses('candidate-job-pin-tip', () => validateCandidate(build({ jobPins: [{ jobId: 'job-1', tip: '0'.repeat(40) }] })));
      refuses('candidate-job-pin-width', () => validateCandidate(build({ jobPins: [{ jobId: 'job-1', tip: wideOid('tip:job-1') }] })));
      refuses('candidate-engine-revision', () => validateCandidate(build({ engineRevision: '' })));
      refuses('candidate-state', () => validateCandidate(build({ state: 'published' })));
    });

    test('a 64-character object format is accepted consistently across oid, tree, base and pins', () => {
      const policyValue = twoProfilePolicy();
      const wide = candidateFor(policyValue, {
        oid: wideOid('commit:cand-1'),
        tree: wideOid('tree:cand-1'),
        baseCertifiedOid: wideOid('base:cand-1'),
        jobPins: [{ jobId: 'job-1', tip: wideOid('tip:job-1') }],
      });
      assert.strictEqual(validateCandidate(wide), wide);
    });
  });

  describe('certification: building a certificate', () => {
    test('two distinct platform profiles produce ONE deterministic certificate that verifies', () => {
      const worldValue = world();
      const first = buildCertificate(worldValue.candidate, worldValue.policy, worldValue.proofs, worldValue.deps);
      const second = buildCertificate(worldValue.candidate, worldValue.policy, worldValue.proofs, worldValue.deps);
      assert.deepStrictEqual(first, second, 'the same evidence always builds the same certificate');
      assert.deepStrictEqual(first.profiles.map((row) => row.id), ['darwin-arm64', 'linux-x64'], 'rows are sorted by profile id');
      assert.deepStrictEqual(first.profiles.map((row) => row.verdict), ['PASS', 'PASS']);
      assert.strictEqual(first.contract, 1);
      assert.strictEqual(first.candidateId, worldValue.candidate.id);
      assert.strictEqual(first.oid, worldValue.candidate.oid);
      assert.strictEqual(first.tree, worldValue.candidate.tree);
      assert.strictEqual(first.planDigest, worldValue.candidate.planDigest);
      assert.strictEqual(first.policyDigest, policyDigest(worldValue.policy));
      assert.strictEqual(first.toolchainDigest, toolchainDigest(worldValue.policy));
      assert.deepStrictEqual(first.missingObligations, []);
      assert.deepStrictEqual(first.debtBatchIds, worldValue.candidate.debtBatchIds);
      assert.strictEqual(first.digest, certificateDigest(first));
      assert.strictEqual(verifyCertificate(first, worldValue.candidate, worldValue.policy, worldValue.proofs, worldValue.deps), true);
    });

    test('a certified candidate revalidates deterministically (the same bytes)', () => {
      const worldValue = world();
      const first = buildCertificate(worldValue.candidate, worldValue.policy, worldValue.proofs, worldValue.deps);
      worldValue.candidate.state = 'certified';
      const again = buildCertificate(worldValue.candidate, worldValue.policy, worldValue.proofs, worldValue.deps);
      assert.deepStrictEqual(again, first);
      assert.strictEqual(verifyCertificate(first, worldValue.candidate, worldValue.policy, worldValue.proofs, worldValue.deps), true);
    });

    test('a debt-free candidate certifies, and its empty debt list is carried verbatim', () => {
      const policyValue = twoProfilePolicy();
      const worldValue = world({ policy: policyValue, candidate: candidateFor(policyValue, { debtBatchIds: [] }) });
      const certificate = buildCertificate(worldValue.candidate, worldValue.policy, worldValue.proofs, worldValue.deps);
      assert.deepStrictEqual(certificate.debtBatchIds, []);
      assert.strictEqual(verifyCertificate(certificate, worldValue.candidate, worldValue.policy, worldValue.proofs, worldValue.deps), true);
    });

    test('requiredProfiles order is not a permission, but the set must be exactly the policy profiles', () => {
      const worldValue = world();
      const reversed = { ...worldValue.candidate, requiredProfiles: [...worldValue.candidate.requiredProfiles].reverse() };
      assert.deepStrictEqual(
        buildCertificate(reversed, worldValue.policy, worldValue.proofs, worldValue.deps),
        buildCertificate(worldValue.candidate, worldValue.policy, worldValue.proofs, worldValue.deps),
      );
      refuses('candidate-required-profiles', () => buildCertificate(
        { ...worldValue.candidate, requiredProfiles: ['linux-x64'] },
        worldValue.policy, worldValue.proofs, worldValue.deps,
      ));
    });

    test('the policy is not assumed first-pass: an explicit FLAKY permission certifies, its absence refuses', () => {
      const flakyPolicy = twoProfilePolicy();
      flakyPolicy.profiles[0].allowedFileVerdicts = ['PASS', 'CACHED', 'FLAKY'];
      const permitted = buildTampered((base) => redigest({ ...base, coverage: coverageWith('FLAKY', 1) }), flakyPolicy);
      assert.deepStrictEqual(permitted.profiles.map((row) => row.verdict), ['PASS', 'PASS']);
      refuses('receipt-verdict-unpermitted', () => buildTampered((base) => redigest({ ...base, coverage: coverageWith('FLAKY', 1) })));
    });

    test('an exact proof set is required: missing, unknown, duplicate and shared receipts all refuse', () => {
      const worldValue = world();
      const proofs = worldValue.proofs;
      const build = (proofsValue) => buildCertificate(worldValue.candidate, worldValue.policy, proofsValue, worldValue.deps);
      refuses('proof-missing-profile', () => build([proofs[0]]));
      refuses('proof-profile-unknown', () => build([...proofs, { id: 'windows-x64', path: recordPath('windows-x64'), receiptDigest: digest('receipt:windows-x64') }]));
      refuses('proof-duplicate', () => build([...proofs, proofs[0]]));
      refuses('proof-digest-duplicate', () => build([proofs[0], { ...proofs[1], receiptDigest: proofs[0].receiptDigest }]));
      refuses('proof-path', () => build([{ ...proofs[0], path: 'evidence/final.json' }, proofs[1]]));
      refuses('proof-path', () => build([{ ...proofs[0], path: '/evidence/\u0007final.json' }, proofs[1]]));
      refuses('proof-shape', () => build([{ ...proofs[0], digest: proofs[0].receiptDigest }, proofs[1]]));
      refuses('proof-digest', () => build([{ ...proofs[0], receiptDigest: digest('receipt:other').toUpperCase() }, proofs[1]]));
    });

    test('one run cannot certify two profiles, and a proof digest must be the record digest', () => {
      const worldValue = world();
      // Both records claim the SAME run — the first run id this candidate ALLOWS — so the first proof
      // passes on its own merits and the second reaches the duplicate-run refusal. A run id outside
      // candidate.runIds would refuse earlier, on the receipt-run-id rule, and prove nothing here.
      const sharedRunId = worldValue.candidate.runIds[0];
      const shared = world({
        policy: worldValue.policy,
        candidate: worldValue.candidate,
        record: (profileValue, base) => redigest({ ...base, runId: sharedRunId }),
      });
      assert.ok(worldValue.candidate.runIds.includes(sharedRunId), 'the shared run id is one the candidate allows');
      refuses('proof-run-duplicate', () => buildCertificate(shared.candidate, shared.policy, shared.proofs, shared.deps));
      refuses('receipt-digest', () => buildCertificate(
        worldValue.candidate, worldValue.policy,
        [{ ...worldValue.proofs[0], receiptDigest: digest('receipt:other') }, worldValue.proofs[1]], worldValue.deps,
      ));
    });

    test('a reader is required, must answer synchronously, and its typed refusal propagates unchanged', () => {
      const worldValue = world();
      refuses('reader-missing', () => buildCertificate(worldValue.candidate, worldValue.policy, worldValue.proofs, {}));
      refuses('reader-missing', () => buildCertificate(worldValue.candidate, worldValue.policy, worldValue.proofs, null));
      refuses('receipt-async', () => buildCertificate(worldValue.candidate, worldValue.policy, worldValue.proofs, {
        readFinalReceipt: async () => worldValue.records[recordPath('linux-x64')],
      }));
      refuses('receipt-missing', () => buildCertificate(worldValue.candidate, worldValue.policy, worldValue.proofs, { readFinalReceipt: () => null }));
      const refusal = new Error('the record is not 0600');
      refusal.code = 'receipt-not-private';
      try {
        buildCertificate(worldValue.candidate, worldValue.policy, worldValue.proofs, { readFinalReceipt: () => { throw refusal; } });
        assert.fail('the reader refusal was not propagated');
      } catch (error) {
        assert.strictEqual(error, refusal, 'a typed reader refusal is propagated as the same error');
      }
      const opaque = new Error('boom');
      try {
        buildCertificate(worldValue.candidate, worldValue.policy, worldValue.proofs, { readFinalReceipt: () => { throw opaque; } });
        assert.fail('an untyped reader failure was swallowed');
      } catch (error) {
        assert.ok(error instanceof CertificationError);
        assert.strictEqual(error.code, 'receipt-unreadable');
        assert.strictEqual(error.cause, opaque);
      }
    });

    test('candidate identity, digests and the producer identity are all re-derived from the receipt', () => {
      const cases = [
        ['receipt-contract', (base) => redigest({ ...base, contract: 2 })],
        ['receipt-kind', (base) => redigest({ ...base, kind: 'selection' })],
        ['receipt-mode', (base) => redigest({ ...base, mode: 'full' })],
        ['receipt-verdict', (base) => redigest({ ...base, verdict: 'INCONCLUSIVE' })],
        ['receipt-oid', (base) => redigest({ ...base, oid: oid('commit:other') })],
        ['receipt-tree', (base) => redigest({ ...base, tree: oid('tree:other') })],
        ['receipt-plan-digest', (base) => redigest({ ...base, planDigest: digest('plan:other') })],
        ['receipt-run-id', (base) => redigest({ ...base, runId: 'run-other' })],
        ['receipt-producer-mismatch', (base) => redigest({ ...base, producer: { ...base.producer, arch: 'riscv64' } })],
        ['receipt-producer-mismatch', (base) => redigest({ ...base, producer: { ...base.producer, gateSha256: digest('gate:other') } })],
        ['receipt-producer-mismatch', (base) => redigest({ ...base, producer: { ...base.producer, nodeVersion: 'v26.0.0' } })],
      ];
      for (const [code, tamper] of cases) refuses(code, () => buildTampered(tamper));
    });

    test('a record whose digest does not cover its own bytes is refused', () => {
      // No re-digest: the bytes moved but the digest still names the old ones.
      refuses('receipt-digest-tampered', () => buildTampered((base) => ({ ...base, oid: oid('commit:other') })));
    });

    test('phase evidence: clean status, all-PASS occurrences, no override, no drift, no missing phase', () => {
      const cases = [
        ['receipt-phases', (base) => redigest({ ...base, phases: [] })],
        ['receipt-phase-status', (base) => redigest({ ...base, phases: [{ ...base.phases[0], status: 1 }, base.phases[1]] })],
        ['receipt-occurrences', (base) => redigest({ ...base, phases: [{ ...base.phases[0], occurrences: [] }, base.phases[1]] })],
        ['receipt-occurrence-verdict', (base) => redigest({ ...base, phases: [{ ...base.phases[0], occurrences: [{ ...base.phases[0].occurrences[0], verdict: 'FAIL' }] }, base.phases[1]] })],
        ['receipt-occurrence-override', (base) => redigest({ ...base, phases: [{ ...base.phases[0], occurrences: [{ ...base.phases[0].occurrences[0], overridden: true }] }, base.phases[1]] })],
        ['receipt-occurrence-hash', (base) => redigest({ ...base, phases: [{ ...base.phases[0], occurrences: [{ ...base.phases[0].occurrences[0], executedCommandSha256: null }] }, base.phases[1]] })],
        ['receipt-occurrence-drift', (base) => redigest({ ...base, phases: [{ ...base.phases[0], occurrences: [{ ...base.phases[0].occurrences[0], executedCommandSha256: digest('command:other') }] }, base.phases[1]] })],
        ['receipt-required-phase', (base) => redigest({ ...base, phases: [base.phases[1]] })],
        ['receipt-phase-duplicate', (base) => redigest({ ...base, phases: [base.phases[0], base.phases[0]] })],
        ['receipt-phase-name', (base) => redigest({ ...base, phases: [{ ...base.phases[0], name: 'bad name' }, base.phases[1]] })],
      ];
      for (const [code, tamper] of cases) refuses(code, () => buildTampered(tamper));
    });

    test('coverage counts are known, complete and agree with the accounting walk', () => {
      const coverage = (overrides) => ({ requiredFiles: 3, coveredFiles: 3, missingFiles: 0, accounting: accounting(), ...overrides });
      const cases = [
        ['receipt-coverage-count', coverage({ coveredFiles: null })],
        ['receipt-coverage-count', coverage({ requiredFiles: -1 })],
        ['receipt-coverage-empty', coverage({ requiredFiles: 0, accounting: accounting({ required: 0 }) })],
        ['receipt-coverage-missing', coverage({ missingFiles: 1, accounting: accounting({ missing: 1 }) })],
        ['receipt-coverage-covered', coverage({ requiredFiles: 4 })],
        ['receipt-accounting-contract', coverage({ accounting: accounting({ contract: 1 }) })],
        ['receipt-accounting-unit', coverage({ accounting: accounting({ unit: 'file' }) })],
        ['receipt-accounting-evidence', coverage({ accounting: accounting({ evidence: 'unavailable' }) })],
        ['receipt-accounting-counts', coverage({ accounting: accounting({ covered: 2 }) })],
        ['receipt-by-verdict-keys', coverage({ accounting: accounting({ byVerdict: { PASS: 3 } }) })],
        ['receipt-by-verdict-count', coverage({ accounting: accounting({ byVerdict: { ...accounting().byVerdict, PASS: -1 } }) })],
        ['receipt-by-verdict-total', coverage({ accounting: accounting({ byVerdict: { ...accounting().byVerdict, PASS: 2 } }) })],
        ['receipt-cache-decisions', coverage({ accounting: accounting({ cacheDecisions: null }) })],
        ['receipt-cache-decisions', coverage({ accounting: accounting({ cacheDecisions: { hits: -1 } }) })],
        ['receipt-verdict-unpermitted', coverage({ accounting: accounting({ byVerdict: { ...accounting().byVerdict, PASS: 2, SKIPPED: 1 } }) })],
      ];
      for (const [code, coverageValue] of cases) {
        refuses(code, () => buildTampered((base) => redigest({ ...base, coverage: coverageValue })));
      }
    });

    test('an empty obligation inventory can never certify, even on a canonically re-hashed record', () => {
      // requiredFiles 0 with 3 covered files and clean, non-empty phases: every other fact is valid, so
      // the empty inventory is the ONLY refusal left. redigest() re-hashes the record canonically (the
      // module's own rule), which proves the refusal is not a digest artifact.
      refuses('receipt-coverage-empty', () => buildTampered((base) => redigest({
        ...base,
        coverage: { requiredFiles: 0, coveredFiles: 3, missingFiles: 0, accounting: accounting({ required: 0 }) },
      })));
    });

    test('a superseded candidate, or one frozen under another policy/toolchain, can never certify', () => {
      const worldValue = world();
      refuses('candidate-superseded', () => buildCertificate({ ...worldValue.candidate, state: 'superseded' }, worldValue.policy, worldValue.proofs, worldValue.deps));
      refuses('candidate-policy-digest', () => buildCertificate({ ...worldValue.candidate, policyDigest: digest('policy:other') }, worldValue.policy, worldValue.proofs, worldValue.deps));
      refuses('candidate-toolchain-digest', () => buildCertificate({ ...worldValue.candidate, toolchainDigest: digest('toolchain:other') }, worldValue.policy, worldValue.proofs, worldValue.deps));
      refuses('candidate-shape', () => buildCertificate(null, worldValue.policy, worldValue.proofs, worldValue.deps));
    });

    test('nothing is mutated: frozen inputs build, and every input is byte-identical afterwards', () => {
      const worldValue = world();
      const before = clone({ policy: worldValue.policy, candidate: worldValue.candidate, proofs: worldValue.proofs, records: worldValue.records });
      deepFreeze(worldValue.policy);
      deepFreeze(worldValue.candidate);
      deepFreeze(worldValue.proofs);
      deepFreeze(worldValue.records);
      const certificate = buildCertificate(worldValue.candidate, worldValue.policy, worldValue.proofs, worldValue.deps);
      assert.ok(certificate.digest);
      assert.notStrictEqual(certificate.debtBatchIds, worldValue.candidate.debtBatchIds, 'the certificate copies the debt list');
      assert.deepStrictEqual(clone({ policy: worldValue.policy, candidate: worldValue.candidate, proofs: worldValue.proofs, records: worldValue.records }), before);
    });
  });

  describe('certification: verifying a certificate', () => {
    test('true only for the exact certificate the evidence rebuilds', () => {
      const worldValue = world();
      const certificate = buildCertificate(worldValue.candidate, worldValue.policy, worldValue.proofs, worldValue.deps);
      assert.strictEqual(verifyCertificate(certificate, worldValue.candidate, worldValue.policy, worldValue.proofs, worldValue.deps), true);
      const otherCommit = clone(certificate);
      otherCommit.oid = oid('commit:other');
      otherCommit.digest = certificateDigest(otherCommit);
      assert.strictEqual(verifyCertificate(otherCommit, worldValue.candidate, worldValue.policy, worldValue.proofs, worldValue.deps), false, 'a certificate for another commit is not a verdict');
      const otherPolicy = clone(worldValue.policy);
      otherPolicy.profiles[0].requiredPhases.push('lint');
      refuses('candidate-policy-digest', () => verifyCertificate(certificate, worldValue.candidate, otherPolicy, worldValue.proofs, worldValue.deps));
    });

    test('a relabeled row is false; a certificate whose digest does not cover its bytes is a refusal', () => {
      const worldValue = world();
      const certificate = buildCertificate(worldValue.candidate, worldValue.policy, worldValue.proofs, worldValue.deps);
      const relabeled = clone(certificate);
      relabeled.profiles[0].receiptDigest = digest('receipt:other');
      relabeled.digest = certificateDigest(relabeled);
      assert.strictEqual(verifyCertificate(relabeled, worldValue.candidate, worldValue.policy, worldValue.proofs, worldValue.deps), false);
      refuses('certificate-digest-tampered', () => verifyCertificate(
        { ...certificate, digest: digest('not-the-certificate-digest') }, worldValue.candidate, worldValue.policy, worldValue.proofs, worldValue.deps,
      ));
    });

    test('malformed certificates are typed refusals, not silent falses', () => {
      const worldValue = world();
      const certificate = buildCertificate(worldValue.candidate, worldValue.policy, worldValue.proofs, worldValue.deps);
      const verify = (value) => () => verifyCertificate(value, worldValue.candidate, worldValue.policy, worldValue.proofs, worldValue.deps);
      refuses('certificate-shape', verify({ ...certificate, extra: 1 }));
      refuses('certificate-contract', verify({ ...certificate, contract: 2 }));
      refuses('certificate-profiles', verify({ ...certificate, profiles: [] }));
      refuses('certificate-row-verdict', verify({ ...certificate, profiles: [{ ...certificate.profiles[0], verdict: 'FAIL' }, certificate.profiles[1]] }));
      refuses('certificate-row-duplicate', verify({ ...certificate, profiles: [certificate.profiles[0], certificate.profiles[0]] }));
      refuses('certificate-missing-obligations', verify({ ...certificate, missingObligations: ['boost'] }));
      refuses('certificate-debt-batches', verify({ ...certificate, debtBatchIds: ['../escape'] }));
      refuses('certificate-digest-missing', verify({ ...certificate, digest: null }));
      // Two rows for one debt batch: a certificate cannot claim the same batch twice.
      const doubledDebt = clone(certificate);
      doubledDebt.debtBatchIds = [...doubledDebt.debtBatchIds, doubledDebt.debtBatchIds[0]];
      doubledDebt.digest = certificateDigest(doubledDebt);
      refuses('certificate-debt-duplicate', verify(doubledDebt));
    });

    test('certificateDigest is canonical and excludes the digest field', () => {
      const worldValue = world();
      const certificate = buildCertificate(worldValue.candidate, worldValue.policy, worldValue.proofs, worldValue.deps);
      const reorderedKeys = {
        digest: certificate.digest,
        debtBatchIds: certificate.debtBatchIds,
        missingObligations: certificate.missingObligations,
        profiles: certificate.profiles,
        planDigest: certificate.planDigest,
        toolchainDigest: certificate.toolchainDigest,
        policyDigest: certificate.policyDigest,
        tree: certificate.tree,
        oid: certificate.oid,
        candidateId: certificate.candidateId,
        contract: certificate.contract,
      };
      assert.strictEqual(certificateDigest(reorderedKeys), certificate.digest);
      assert.notStrictEqual(certificateDigest({ ...certificate, tree: oid('tree:other') }), certificate.digest);
    });
  });
}

module.exports = { registerLandingCertificationSuite };
