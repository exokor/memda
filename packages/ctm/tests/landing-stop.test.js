'use strict';
// The truth table of the two predicates the member-withdraw move rests on.
//
// Pure functions over job records read from disk and a lease record — no repository, no runner, no
// clock — so this file is a test/ tier file and pins the rule the integration cases exercise with
// real trains (tests-integration/landing-queue.test.js).

const { test, describe } = require('node:test');
const assert = require('node:assert');

const { shouldAbortTrain, isBatchMemberInFlight } = require('../lib/landing/stop');
// Pure certification group. The cases live in the helper so this entry keeps its file-size headroom —
// require + call only.
const { registerLandingCertificationSuite } = require('./helpers/landing-certification-suite');

registerLandingCertificationSuite();

const CANCEL = { kind: 'cancel', by: null, reason: null, forJob: null, at: '2026-10-31T00:00:00.000Z' };
const PREEMPT = { ...CANCEL, kind: 'preempt' };

// A job record as `queue.readJob` hands it back: identity, its stop request (or none), its batch.
function job(id, stopRequest = null, batch = null, state = 'in_progress') {
  return { id, state, stopRequest, ...(batch ? { batch } : {}) };
}

function batchOf(id, members, attempt = 1) {
  return { id, members, attempt, index: members.indexOf(id) };
}

function leaseOf(jobIds) {
  const record = { contract: 1, pid: 1234, token: 'a'.repeat(32), host: 'test' };
  if (jobIds !== undefined) record.jobIds = jobIds;
  return record;
}

describe('shouldAbortTrain', () => {
  test('an empty list, and a list of unreadable jobs, never abort', () => {
    assert.strictEqual(shouldAbortTrain([]), false);
    assert.strictEqual(shouldAbortTrain(null), false);
    assert.strictEqual(shouldAbortTrain([null, null]), false);
  });

  test('one member: a request of ANY kind aborts — the singleton path of today', () => {
    assert.strictEqual(shouldAbortTrain([job('a')]), false);
    assert.strictEqual(shouldAbortTrain([job('a', PREEMPT)]), true);
    assert.strictEqual(shouldAbortTrain([job('a', CANCEL)]), true);
  });

  test('two members: a lone CANCEL aborts, a lone PREEMPT does not (the boundary rule)', () => {
    assert.strictEqual(shouldAbortTrain([job('a'), job('b')]), false);
    assert.strictEqual(shouldAbortTrain([job('a', PREEMPT), job('b')]), false);
    assert.strictEqual(shouldAbortTrain([job('a'), job('b', PREEMPT)]), false);
    assert.strictEqual(shouldAbortTrain([job('a', CANCEL), job('b')]), true);
    assert.strictEqual(shouldAbortTrain([job('a'), job('b', CANCEL)]), true);
  });

  test('a bisected-away half is not in flight: the running singleton half aborts on its own request', () => {
    // runTrain bisects inside one take, so the runner still lists the requeued half (state `queued`).
    const queuedHalf = job('b', null, null, 'queued');
    assert.strictEqual(shouldAbortTrain([job('a', CANCEL), queuedHalf]), true);
    assert.strictEqual(shouldAbortTrain([job('a', PREEMPT), queuedHalf]), true);
    assert.strictEqual(shouldAbortTrain([job('a'), job('b', CANCEL, null, 'queued')]), false);
  });

  test('two members: every member asked to stop aborts, whatever the kind (today’s rule, kept)', () => {
    assert.strictEqual(shouldAbortTrain([job('a', PREEMPT), job('b', PREEMPT)]), true);
    assert.strictEqual(shouldAbortTrain([job('a', PREEMPT), job('b', CANCEL)]), true);
  });

  test('three members: one cancel is enough; two preempts are not', () => {
    assert.strictEqual(shouldAbortTrain([job('a'), job('b'), job('c')]), false);
    assert.strictEqual(shouldAbortTrain([job('a', PREEMPT), job('b', PREEMPT), job('c')]), false);
    assert.strictEqual(shouldAbortTrain([job('a', PREEMPT), job('b'), job('c', CANCEL)]), true);
  });

  test('an unreadable member is ignored, so it neither masks a cancel nor fakes a whole-train stop', () => {
    // Ignored -> one real member left, and a singleton's one member with a request satisfies "every".
    assert.strictEqual(shouldAbortTrain([job('a', CANCEL), null]), true);
    // …and one real member left with no request is NOT "every member asked to stop".
    assert.strictEqual(shouldAbortTrain([job('a'), null]), false);
    assert.strictEqual(shouldAbortTrain([job('a', PREEMPT), null]), true);
  });

  test('a stopRequest whose kind is neither cancel nor preempt is still a request, never a cancel', () => {
    const odd = { kind: 'weird', by: null, reason: null, forJob: null, at: CANCEL.at };
    assert.strictEqual(shouldAbortTrain([job('a', odd), job('b')]), false);
    assert.strictEqual(shouldAbortTrain([job('a', odd), job('b', odd)]), true);
  });
});

describe('isBatchMemberInFlight', () => {
  test('true only for a job the running lease advertises as one of a >= 2-member train', () => {
    const jobA = job('a', null, batchOf('a', ['a', 'b']));
    assert.strictEqual(isBatchMemberInFlight(jobA, leaseOf(['a', 'b'])), true);
  });

  test('a lease with no jobIds (an older runner) answers false — today’s refusal path', () => {
    const jobA = job('a', null, batchOf('a', ['a', 'b']));
    assert.strictEqual(isBatchMemberInFlight(jobA, leaseOf()), false);
    assert.strictEqual(isBatchMemberInFlight(jobA, leaseOf(null)), false);
  });

  test('a singleton, a batch of one, and a job the lease does not name are all false', () => {
    assert.strictEqual(isBatchMemberInFlight(job('a'), leaseOf(['a'])), false);
    assert.strictEqual(isBatchMemberInFlight(job('a', null, batchOf('a', ['a'])), leaseOf(['a'])), false);
    assert.strictEqual(isBatchMemberInFlight(job('a', null, batchOf('a', ['a', 'b'])), leaseOf(['b', 'c'])), false);
    // A member re-taken ALONE (the bisected half) carries a batch of one — never a withdraw candidate.
    assert.strictEqual(isBatchMemberInFlight(job('a', null, batchOf('a', ['a'], 2)), leaseOf(['a', 'b'])), false);
  });

  test('a missing job or a missing lease is false, never a throw', () => {
    assert.strictEqual(isBatchMemberInFlight(null, leaseOf(['a', 'b'])), false);
    assert.strictEqual(isBatchMemberInFlight(job('a', null, batchOf('a', ['a', 'b'])), null), false);
    assert.strictEqual(isBatchMemberInFlight(null, null), false);
  });
});

// Publication policy: strict control schema and exact promotion authorization.
const publicationPromotion = (o = {}) => ({ epochId: 'e1', generation: 1, from: 'a'.repeat(40),
  sha: 'b'.repeat(40), certificateDigest: 'c'.repeat(64), token: 'd'.repeat(64), ...o });
const publicationControl = (o = {}) => ({ contract: 1, controlVersion: 1, revision: 1,
  installationId: 'local', publisherId: 'local', target: 'main', remote: 'origin',
  remoteUrl: 'https://example.com/repo.git', remoteBranch: 'main', activeEpochId: null,
  publication: 'open', owner: null, reason: null, promotion: null, ...o });
const publicationHeld = (o = {}) => publicationControl({ publication: 'held', activeEpochId: 'e1',
  owner: 'local', reason: 'maintenance', promotion: publicationPromotion(), ...o });
const controlInvalid = (error) => error instanceof Error && error.code === 'control_invalid';

describe('publication policy validateControl', () => {
  test('accepts an open control and returns the same record', () => {
    const { validateControl } = require('../lib/landing/publication-policy');
    const control = publicationControl();
    assert.strictEqual(validateControl(control), control);
    assert.deepStrictEqual(control, publicationControl());
  });

  test('accepts a held control with an exact promotion, sha1 or sha256', () => {
    const { validateControl } = require('../lib/landing/publication-policy');
    const control = publicationHeld();
    const heldNoIntent = publicationHeld({ promotion: null });
    assert.strictEqual(validateControl(heldNoIntent), heldNoIntent);
    assert.strictEqual(validateControl(control), control);
    assert.strictEqual(validateControl(publicationHeld({ revision: 7 })).revision, 7);
    const sha256 = publicationHeld({ promotion: publicationPromotion({ from: 'a'.repeat(64), sha: 'b'.repeat(64) }) });
    assert.deepStrictEqual(validateControl(sha256), sha256);
  });

  test('rejects non-records and unknown versions', () => {
    const { validateControl } = require('../lib/landing/publication-policy');
    const bad = [null, undefined, publicationControl({ contract: 2 }), publicationControl({ controlVersion: 2 })];
    for (const control of bad) assert.throws(() => validateControl(control), controlInvalid);
  });

  test('rejects unknown keys, bad revisions and bad states', () => {
    const { validateControl } = require('../lib/landing/publication-policy');
    const bad = [publicationControl({ extra: 'x' }), publicationControl({ revision: 0 }),
      publicationControl({ revision: -1 }), publicationControl({ revision: 1.5 }),
      publicationControl({ publication: 'frozen' }), publicationControl({ activeEpochId: 'e1' })];
    for (const control of bad) assert.throws(() => validateControl(control), controlInvalid);
  });

  test('rejects a held control missing epoch, owner or reason', () => {
    const { validateControl } = require('../lib/landing/publication-policy');
    const bad = [publicationHeld({ activeEpochId: null }), publicationHeld({ owner: null }),
      publicationHeld({ reason: null })];
    for (const control of bad) assert.throws(() => validateControl(control), controlInvalid);
  });

  test('rejects promotion mismatches, zero or mixed OIDs and unknown keys', () => {
    const { validateControl } = require('../lib/landing/publication-policy');
    const bad = [publicationPromotion({ epochId: 'e2' }), publicationPromotion({ generation: 0 }),
      publicationPromotion({ from: '0'.repeat(40) }), publicationPromotion({ sha: '0'.repeat(64) }),
      publicationPromotion({ from: 'a'.repeat(64) }), publicationPromotion({ sha: 'b'.repeat(64) }),
      publicationPromotion({ certificateDigest: 'c'.repeat(63) }), publicationPromotion({ extra: 'x' })];
    for (const promotion of bad) assert.throws(() => validateControl(publicationHeld({ promotion })), controlInvalid);
  });
});

// Publication and main updates require the currently authorized destination and intent.
const publicationRequest = (o = {}) => ({ remote: 'origin', remoteUrl: 'https://example.com/repo.git', remoteBranch: 'main', sha: 'b'.repeat(40), ...o });
const publicationMainRequest = (o = {}) => ({ ref: 'refs/heads/main', oldOid: 'a'.repeat(40), newOid: 'b'.repeat(40), epochId: 'e1', generation: 1, promotionToken: 'd'.repeat(64), ...o });
const publicationIntent = { epochId: 'e1', generation: 1, certificateDigest: 'c'.repeat(64), promotionToken: 'd'.repeat(64) };
const publicationHolding = (o = {}) => publicationControl({ publication: 'holding', activeEpochId: 'e1', owner: 'local', reason: 'maintenance', ...o });
const publicationFrozen = (o = {}) => publicationHeld({ promotion: null, ...o });
const publicationThrows = (fn, code) => assert.throws(fn, (error) => error instanceof Error && error.code === code);
const publicationSnapshot = (value) => JSON.parse(JSON.stringify(value));

describe('publication policy assertions', () => {
  test('null control admits legacy pushes; undefined is invalid', () => {
    const { assertPublishAllowed } = require('../lib/landing/publication-policy');
    const request = publicationRequest();
    assert.deepStrictEqual(assertPublishAllowed(null, request), { legacy: true });
    assert.deepStrictEqual(assertPublishAllowed(null, { ...request, epochId: null, promotionToken: undefined }), { legacy: true });
    publicationThrows(() => assertPublishAllowed(null, { ...request, ...publicationIntent }), 'epoch_not_initialized');
    publicationThrows(() => assertPublishAllowed(undefined, request), 'control_invalid');
  });
  test('open control refuses authorization fields and forged identity', () => {
    const { assertPublishAllowed } = require('../lib/landing/publication-policy');
    const control = publicationControl();
    assert.deepStrictEqual(assertPublishAllowed(control, publicationRequest()), { legacy: false });
    for (const field of Object.keys(publicationIntent)) {
      publicationThrows(() => assertPublishAllowed(control, { ...publicationRequest(), [field]: publicationIntent[field] }), 'promotion_stale');
    }
    publicationThrows(() => assertPublishAllowed(publicationControl({ publisherId: 'other' }),
      publicationRequest({ installationId: 'other' })), 'publisher_required');
  });
  test('rejects a wrong destination and a malformed sha', () => {
    const { assertPublishAllowed } = require('../lib/landing/publication-policy');
    const control = publicationControl();
    const destinations = [{ remote: 'upstream' }, { remoteUrl: 'https://example.com/other.git' }, { remoteBranch: 'release' }];
    for (const destination of destinations) {
      publicationThrows(() => assertPublishAllowed(control, publicationRequest(destination)), 'publication_target_mismatch');
    }
    publicationThrows(() => assertPublishAllowed(control, publicationRequest({ sha: 'not-a-sha' })), 'publication_request_invalid');
  });
  test('holding and held controls freeze pushes', () => {
    const { assertPublishAllowed } = require('../lib/landing/publication-policy');
    publicationThrows(() => assertPublishAllowed(publicationHolding(), publicationRequest()), 'publication_held');
    publicationThrows(() => assertPublishAllowed(publicationFrozen(), publicationRequest()), 'publication_held');
  });
  test('held control accepts only the exact promotion intent', () => {
    const { assertPublishAllowed } = require('../lib/landing/publication-policy');
    const control = publicationHeld();
    const request = { ...publicationRequest(), ...publicationIntent };
    assert.deepStrictEqual(assertPublishAllowed(control, request), { legacy: false });
    const wrong = { epochId: 'e2', generation: 2, certificateDigest: 'e'.repeat(64), promotionToken: 'e'.repeat(64), sha: 'c'.repeat(40) };
    for (const field of Object.keys(wrong)) {
      publicationThrows(() => assertPublishAllowed(control, { ...request, [field]: wrong[field] }), 'promotion_stale');
    }
  });
  test('main updates follow freeze, promotion and no-override rules', () => {
    const { assertMainUpdateAllowed } = require('../lib/landing/publication-policy');
    const open = publicationControl();
    const override = (request) => assertMainUpdateAllowed(publicationHolding(), request);
    assert.deepStrictEqual(assertMainUpdateAllowed(null, publicationMainRequest()), { legacy: true });
    assert.deepStrictEqual(assertMainUpdateAllowed(open, publicationMainRequest()), { legacy: false });
    assert.deepStrictEqual(assertMainUpdateAllowed(publicationHolding(), publicationMainRequest({ ref: 'refs/heads/topic' })), { legacy: false });
    publicationThrows(() => override(publicationMainRequest({ allowManual: true })), 'main_frozen');
    publicationThrows(() => assertMainUpdateAllowed(publicationFrozen(), publicationMainRequest()), 'main_frozen');
    publicationThrows(() => override(publicationMainRequest({ ref: undefined })), 'publication_request_invalid');
    publicationThrows(() => override({}), 'publication_request_invalid');
  });
  test('held main update requires the exact promotion binding', () => {
    const { assertMainUpdateAllowed } = require('../lib/landing/publication-policy');
    const control = publicationHeld();
    const request = publicationMainRequest();
    assert.deepStrictEqual(assertMainUpdateAllowed(control, request), { legacy: false });
    const wrong = { oldOid: 'c'.repeat(40), newOid: 'c'.repeat(40), epochId: 'e2', generation: 2, promotionToken: 'e'.repeat(64) };
    for (const field of Object.keys(wrong)) {
      publicationThrows(() => assertMainUpdateAllowed(control, { ...request, [field]: wrong[field] }), 'promotion_stale');
    }
    publicationThrows(() => assertMainUpdateAllowed(publicationHeld({ publisherId: 'other' }), request), 'publisher_required');
  });
  test('leaves the control and the request untouched', () => {
    const { assertPublishAllowed, assertMainUpdateAllowed } = require('../lib/landing/publication-policy');
    const open = publicationControl();
    const held = publicationHeld();
    const request = publicationRequest();
    const mainRequest = publicationMainRequest();
    const before = publicationSnapshot([open, held, request, mainRequest]);
    assertPublishAllowed(open, request);
    assertPublishAllowed(held, { ...request, ...publicationIntent });
    assertMainUpdateAllowed(held, mainRequest);
    assert.deepStrictEqual(publicationSnapshot([open, held, request, mainRequest]), before);
  });
});

// A hold without a promotion remains closed even when a request claims authorization.
describe('publication policy hold precedence', () => {
  test('an uncertified hold blocks forged authorization intent', () => {
    const { assertPublishAllowed, assertMainUpdateAllowed } = require('../lib/landing/publication-policy');
    const control = publicationFrozen();
    publicationThrows(() => assertPublishAllowed(control, { ...publicationRequest(), ...publicationIntent }), 'publication_held');
    publicationThrows(() => assertMainUpdateAllowed(control, publicationMainRequest()), 'main_frozen');
    publicationThrows(() => assertMainUpdateAllowed(control, publicationMainRequest({ allowManual: true })), 'main_frozen');
  });
  test('a certified hold still needs every push intent field', () => {
    const { assertPublishAllowed } = require('../lib/landing/publication-policy');
    publicationThrows(() => assertPublishAllowed(publicationHeld(), publicationRequest()), 'promotion_stale');
    for (const field of ['epochId', 'generation', 'certificateDigest', 'promotionToken']) {
      const request = { ...publicationRequest(), ...publicationIntent };
      delete request[field];
      publicationThrows(() => assertPublishAllowed(publicationHeld(), request), 'promotion_stale');
    }
  });
  test('a certified hold still needs every main binding field', () => {
    const { assertMainUpdateAllowed } = require('../lib/landing/publication-policy');
    const bindings = ['oldOid', 'newOid', 'epochId', 'generation', 'promotionToken'];
    assert.deepStrictEqual(assertMainUpdateAllowed(publicationHeld(), publicationMainRequest()), { legacy: false });
    for (const field of bindings) {
      const request = publicationMainRequest();
      delete request[field];
      publicationThrows(() => assertMainUpdateAllowed(publicationHeld(), request), 'promotion_stale');
    }
  });
  test('an undefined control fails both entry points', () => {
    const { assertPublishAllowed, assertMainUpdateAllowed } = require('../lib/landing/publication-policy');
    publicationThrows(() => assertPublishAllowed(undefined, publicationRequest()), 'control_invalid');
    publicationThrows(() => assertMainUpdateAllowed(undefined, publicationMainRequest()), 'control_invalid');
  });
});

// --- lib/landing/publication-hooks.js — input protocol + pre-push / ref-transaction policy ---

const hex = (ch, n = 40) => ch.repeat(n);
const ZERO = hex('0');
const TOKEN = hex('c', 64);
const TARGET = 'refs/heads/main';
const OC = {
  contract: 1, controlVersion: 1, revision: 1, installationId: 'box-a', publisherId: 'box-a',
  target: 'main', remote: 'origin', remoteUrl: '/tmp/origin.git', remoteBranch: 'main',
  activeEpochId: null, publication: 'open', owner: null, reason: null, promotion: null,
};
const HC = { ...OC, activeEpochId: 'e1', owner: 'owner', reason: 'repair', publication: 'held' };
const PROM = { epochId: 'e1', generation: 1, from: hex('1'), sha: hex('2'), certificateDigest: hex('a', 64), token: hex('b', 64) };
const authJson = (promotionToken) => JSON.stringify({ epochId: 'e1', generation: 1, certificateDigest: PROM.certificateDigest, promotionToken });
const heldEnv = (promotionToken) => ({ LAND_TOKEN: TOKEN, LAND_PUBLICATION_AUTH: authJson(promotionToken) });
const pushMain = () => `refs/heads/topic ${hex('a')} ${TARGET} ${hex('b')}`;
const refMain = () => `${hex('1')} ${hex('2')} ${TARGET}`;
const refLine = (o, n, ref) => `${o} ${n} ${ref}`;
const code = (c) => (err) => !!err && err.code === c;
const eq = (a, b, m) => assert.deepEqual(a, b, m);
const throws = (fn, c, m) => assert.throws(fn, code(c), m);
const LEASE = { token: TOKEN, pid: 991 };
const refDeps = (kill = () => {}, control = OC) => ({ readControl: () => control, readLease: () => LEASE, kill });
const refArgs = (extra = {}) => ({ phase: 'prepared', input: refMain(), targetRef: TARGET, env: { LAND_TOKEN: TOKEN }, resolveOid: () => hex('1'), ...extra });

test.describe('publication hooks — push/ref input protocol', () => {
  test('keeps row order, accepts 40/64 lowercase hex and all-zero oids, empty => []', () => {
    const { parsePushInput, parseRefInput } = require('../lib/landing/publication-hooks');
    eq(parsePushInput(''), []);
    eq(parsePushInput('\n'), []);
    eq(parseRefInput(''), []);
    eq(parsePushInput([
      `refs/heads/topic ${hex('a')} refs/heads/topic ${ZERO}`,
      `refs/heads/main ${hex('b', 64)} ${TARGET} ${hex('c', 64)}`,
    ].join('\n') + '\n'), [
      { localRef: 'refs/heads/topic', localOid: hex('a'), remoteRef: 'refs/heads/topic', remoteOid: ZERO },
      { localRef: TARGET, localOid: hex('b', 64), remoteRef: TARGET, remoteOid: hex('c', 64) },
    ]);
    eq(parseRefInput(`${ZERO} ${hex('d')} ${TARGET}\n${hex('e', 64)} ${hex('0', 64)} refs/tags/v1`), [
      { oldOid: ZERO, newOid: hex('d'), ref: TARGET },
      { oldOid: hex('e', 64), newOid: hex('0', 64), ref: 'refs/tags/v1' },
    ]);
  });

  test('malformed rows throw hook_input_invalid (fields, case, length, non-hex, mixed lengths)', () => {
    const { parsePushInput, parseRefInput } = require('../lib/landing/publication-hooks');
    for (const bad of [
      `${TARGET} ${hex('a')} ${TARGET}`,
      `${TARGET} ${hex('a')} ${TARGET} ${hex('b')} extra`,
      `${TARGET} ${hex('A')} ${TARGET} ${hex('b')}`,
      `${TARGET} ${hex('a').slice(1)} ${TARGET} ${hex('b')}`,
      `${TARGET} ${hex('a')} ${TARGET} ${hex('b', 64)}`,
    ]) throws(() => parsePushInput(bad), 'hook_input_invalid', bad);
    for (const bad of [`${ZERO} ${hex('d')}`, `${ZERO} ${hex('d')} ${TARGET} extra`, `${ZERO} ${hex('d', 64).slice(1)} ${TARGET}`]) {
      throws(() => parseRefInput(bad), 'hook_input_invalid', bad);
    }
  });
});

test.describe('publication hooks — pre-push', () => {
  test('no target ref row reads control but never admits publication', () => {
    const { handlePrePush } = require('../lib/landing/publication-hooks');
    const calls = [];
    const deps = { readControl: () => { calls.push('readControl'); return OC; }, admitPublish: () => calls.push('admit'), joinPublish: () => calls.push('join') };
    const out = handlePrePush('/root', { input: `refs/heads/topic ${hex('a')} refs/heads/topic ${hex('b')}`, remote: 'origin', remoteUrl: OC.remoteUrl, env: {}, parentPid: 11 }, deps);
    eq(out, { protected: false });
    eq(calls, ['readControl']);
  });

  test('guards: epoch_not_initialized, publication_target_mismatch before admit, two target rows', () => {
    const { handlePrePush } = require('../lib/landing/publication-hooks');
    const calls = [];
    const leaked = () => eq(calls.includes('admit') || calls.includes('join'), false, `publish leaked: ${calls}`);
    const mk = (control) => ({ readControl: () => { calls.push('readControl'); return control; }, admitPublish: () => calls.push('admit'), joinPublish: () => calls.push('join') });
    const args = { input: pushMain(), remote: 'origin', remoteUrl: OC.remoteUrl, env: {} };
    throws(() => handlePrePush('/r', args, mk(null)), 'epoch_not_initialized');
    throws(() => handlePrePush('/r', { ...args, remoteUrl: '/tmp/other.git' }, mk(OC)), 'publication_target_mismatch');
    leaked();
    throws(() => handlePrePush('/r', { ...args, input: [pushMain(), pushMain()].join('\n') }, mk(OC)), 'hook_input_invalid');
    leaked();
  });

  test('admit path binds control.remote/remoteBranch and the target row local oid, with the parent pid', () => {
    const { handlePrePush } = require('../lib/landing/publication-hooks');
    const seen = [];
    const deps = { readControl: () => OC, admitPublish: (...a) => (seen.push(a), { admissionId: 'adm-1' }), joinPublish: () => { throw new Error('join must not run without LAND_PUBLICATION_TOKEN'); } };
    const out = handlePrePush('/root', { input: pushMain(), remote: 'upstream', remoteUrl: OC.remoteUrl, env: {}, parentPid: 4242 }, deps);
    eq(seen, [['/root', { remote: 'origin', remoteUrl: '/tmp/origin.git', remoteBranch: 'main', sha: hex('a'), epochId: null, generation: null, certificateDigest: null, promotionToken: null }, { pid: 4242 }]]);
    eq(out, { protected: true, admission: { admissionId: 'adm-1' } });
  });

  test('token path joins instead of admitting; invalid auth throws promotion_stale before publishing', () => {
    const { handlePrePush } = require('../lib/landing/publication-hooks');
    const seen = [];
    const deps = { readControl: () => OC, joinPublish: (...a) => (seen.push(a), { admissionId: 'adm-2' }), admitPublish: () => { throw new Error('admit must not run when a token is present'); } };
    const env = { LAND_PUBLICATION_TOKEN: hex('f', 64), LAND_PUBLICATION_AUTH: authJson(PROM.token) };
    const out = handlePrePush('/r', { input: pushMain(), remote: 'origin', remoteUrl: OC.remoteUrl, env, parentPid: 7 }, deps);
    eq(seen, [['/r', hex('f', 64), { remote: 'origin', remoteUrl: '/tmp/origin.git', remoteBranch: 'main', sha: hex('a'), ...JSON.parse(env.LAND_PUBLICATION_AUTH) }, { pid: 7 }]]);
    eq(out, { protected: true, admission: { admissionId: 'adm-2' } });
    const calls = [];
    const spy = { readControl: () => OC, admitPublish: () => calls.push('admit'), joinPublish: () => calls.push('join') };
    throws(() => handlePrePush('/r', { input: pushMain(), remote: 'origin', remoteUrl: OC.remoteUrl, env: { LAND_PUBLICATION_AUTH: '{not json' } }, spy), 'promotion_stale');
    throws(() => handlePrePush('/r', { input: pushMain(), remote: 'origin', remoteUrl: OC.remoteUrl, env: { LAND_PUBLICATION_AUTH: JSON.stringify({ epochId: 'e1', generation: 1, certificateDigest: hex('a', 64) }) } }, spy), 'promotion_stale');
    eq(calls, []);
  });
});

test.describe('publication hooks — reference transaction', () => {
  test('unprepared phase or non-target ref returns {protected:false} without reading the lease', () => {
    const { handleReferenceTransaction } = require('../lib/landing/publication-hooks');
    const calls = [];
    const deps = { readControl: () => { calls.push('readControl'); return OC; }, readLease: () => { calls.push('readLease'); return LEASE; }, kill: () => calls.push('kill') };
    eq(handleReferenceTransaction('/r', refArgs({ phase: 'committed' }), deps), { protected: false });
    eq(calls, []);
    eq(handleReferenceTransaction('/r', refArgs({ input: refLine(hex('1'), hex('2'), 'refs/heads/topic') }), deps), { protected: false });
    eq(calls.includes('readLease') || calls.includes('kill'), false, `lease read leaked: ${calls}`);
  });

  test('a live writer lease is required even for an open publication; manual env cannot bypass it', () => {
    const { handleReferenceTransaction } = require('../lib/landing/publication-hooks');
    const killed = [];
    const boom = (c) => () => { const err = new Error(c); err.code = c; throw err; };
    const mk = (kill) => ({ readControl: () => OC, readLease: () => LEASE, kill: (pid) => { killed.push(pid); return kill(); } });
    throws(() => handleReferenceTransaction('/r', refArgs({ env: { LAND_TOKEN: TOKEN, LAND_ALLOW_MANUAL: '1' } }), mk(boom('ESRCH'))), 'main_writer_required');
    throws(() => handleReferenceTransaction('/r', refArgs({ env: { LAND_TOKEN: hex('d', 64) } }), mk(boom('ESRCH'))), 'main_writer_required');
    throws(() => handleReferenceTransaction('/r', refArgs(), mk(boom('EIO'))), 'lease_unverifiable');
    eq(killed, [991, 991]);
    eq(handleReferenceTransaction('/r', refArgs(), mk(boom('EPERM'))), { protected: true });
    eq(killed, [991, 991, 991]);
  });

  test('zero old oid resolves to the exact promotion base; mismatched intent and deletion refuse', () => {
    const { handleReferenceTransaction } = require('../lib/landing/publication-hooks');
    const deps = refDeps(undefined, { ...HC, promotion: PROM });
    const resolved = [];
    const args = refArgs({ input: refLine(ZERO, PROM.sha, TARGET), env: heldEnv(PROM.token),
      resolveOid: (ref) => { resolved.push(ref); return PROM.from; } });
    eq(handleReferenceTransaction('/r', args, deps), { protected: true });
    eq(resolved, [TARGET]);
    throws(() => handleReferenceTransaction('/r', { ...args, input: refLine(PROM.from, hex('3'), TARGET) }, deps), 'promotion_stale');
    throws(() => handleReferenceTransaction('/r', { ...args, env: heldEnv(hex('9', 64)) }, deps), 'promotion_stale');
    const auth = { ...JSON.parse(authJson(PROM.token)), generation: 2 };
    throws(() => handleReferenceTransaction('/r', { ...args, env: { LAND_TOKEN: TOKEN, LAND_PUBLICATION_AUTH: JSON.stringify(auth) } }, deps), 'promotion_stale');
    throws(() => handleReferenceTransaction('/r', { ...args, input: refLine(PROM.from, ZERO, TARGET) }, deps), 'hook_input_invalid');
    throws(() => handleReferenceTransaction('/r', { ...args, env: { LAND_TOKEN: TOKEN, LAND_ALLOW_MANUAL: '1' } }, refDeps(undefined, HC)), 'main_frozen');
  });
});

test.describe('publication hooks — input strictness, control validation, secret-free errors', () => {
  test('parser accepts tab separators and rejects NUL or embedded whitespace in a field', () => {
    const { parsePushInput, parseRefInput } = require('../lib/landing/publication-hooks');
    eq(parsePushInput(`refs/heads/topic\t${hex('a')}\t${TARGET}\t${hex('b')}`), [{ localRef: 'refs/heads/topic', localOid: hex('a'), remoteRef: TARGET, remoteOid: hex('b') }]);
    eq(parseRefInput(`${ZERO}\t${hex('d')}\t${TARGET}`), [{ oldOid: ZERO, newOid: hex('d'), ref: TARGET }]);
    throws(() => parsePushInput(`refs/heads/topic ${hex('a')} ${TARGET}\u0000 ${hex('b')}`), 'hook_input_invalid');
    throws(() => parsePushInput(`refs/heads/to\u00a0pic ${hex('a')} ${TARGET} ${hex('b')}`), 'hook_input_invalid');
  });

  test('strict control => control_invalid (undefined too); null => epoch_not_initialized; unrelated ref stays read-free', () => {
    const { handlePrePush, handleReferenceTransaction } = require('../lib/landing/publication-hooks');
    const calls = [];
    const deps = (control) => ({ readControl: () => control, admitPublish: () => calls.push('admit'), joinPublish: () => calls.push('join') });
    const args = { input: pushMain(), remote: 'origin', remoteUrl: OC.remoteUrl, env: {}, parentPid: 77 };
    throws(() => handlePrePush('/r', args, deps({ ...OC, contract: 2 })), 'control_invalid');
    throws(() => handlePrePush('/r', args, deps({ ...OC, extra: true })), 'control_invalid');
    throws(() => handlePrePush('/r', args, deps(undefined)), 'control_invalid');
    throws(() => handlePrePush('/r', args, deps(null)), 'epoch_not_initialized');
    eq(calls, []);
    const blind = { readControl: () => { throw new Error('readControl must not run for an unrelated ref'); } };
    eq(handleReferenceTransaction('/r', refArgs({ input: refLine(hex('1'), hex('2'), 'refs/heads/topic'), targetRef: TARGET }), blind), { protected: false });
  });

  test('malformed auth/token => promotion_stale with no echoed secret; bad url => publication_target_mismatch', () => {
    const { handlePrePush } = require('../lib/landing/publication-hooks');
    const M = `SECRET-${hex('9', 8)}`;
    const calls = [];
    const deps = { readControl: () => OC, admitPublish: () => calls.push('admit'), joinPublish: () => calls.push('join') };
    const args = (env) => ({ input: pushMain(), remote: 'origin', remoteUrl: OC.remoteUrl, env, parentPid: 5 });
    const full = JSON.parse(authJson(PROM.token));
    const bad = [
      { LAND_PUBLICATION_AUTH: '' },
      { LAND_PUBLICATION_AUTH: null },
      { LAND_PUBLICATION_AUTH: JSON.stringify({ ...full, extra: M }) },
      { LAND_PUBLICATION_AUTH: JSON.stringify({ ...full, epochId: `e1${M}\t` }) },
      { LAND_PUBLICATION_TOKEN: '' },
      { LAND_PUBLICATION_TOKEN: null },
      { LAND_PUBLICATION_AUTH: `{ bad json ${M}` },
    ];
    const chk = (expected) => (err) => { eq(err.code, expected); eq(err.message.includes(M), false, 'message must not echo caller input'); return true; };
    for (const env of bad) assert.throws(() => handlePrePush('/r', args(env), deps), chk('promotion_stale'));
    assert.throws(() => handlePrePush('/r', { ...args({}), remoteUrl: `${OC.remoteUrl}?${M}` }, deps), chk('publication_target_mismatch'));
    eq(calls, []);
  });
});

// --- lib/landing/publication-policy-v2.js — ControlV2 ---
//
// ControlV2 is the v1 record with controlVersion 2 and exactly one new key, `integration`: the
// durable LOCAL integration intent (which ref may advance before certification, and the exact OIDs
// the in-flight transaction may move between). The v1 cases above are unchanged and still run.

const integrationV2 = (o = {}) => ({ mode: 'optimistic-main', ref: 'refs/heads/main',
  validatedRef: 'refs/heads/validated/main', generation: 1, intentId: null,
  expectedFrom: null, expectedTo: null, ...o });
const controlV2 = (o = {}) => ({ ...publicationControl({ controlVersion: 2 }),
  integration: integrationV2(), ...o });
const controlV2Held = (o = {}) => controlV2({ publication: 'held', activeEpochId: 'e1',
  owner: 'local', reason: 'eventual', promotion: publicationPromotion(), ...o });
const v2Intent = { intentId: 'intent-1', expectedFrom: 'a'.repeat(40), expectedTo: 'c'.repeat(40) };
const v2Request = (o = {}) => ({ oldOid: v2Intent.expectedFrom, newOid: v2Intent.expectedTo,
  generation: 1, intentId: v2Intent.intentId, ...o });
const controlV2Intent = (o = {}) => controlV2Held({ integration: integrationV2(v2Intent), ...o });
const integrationRef = integrationV2({ mode: 'integration-ref', ref: 'refs/heads/landing/integration',
  validatedRef: 'refs/heads/validated/main', ...v2Intent });
const promotion = (o = {}) => ({ epochId: 'e1', generation: 1, from: 'a'.repeat(40), sha: 'b'.repeat(40),
  certificateDigest: 'c'.repeat(64), token: 'd'.repeat(64), ...o });
const lockstepV2 = (o = {}) => controlV2({ publication: 'held', activeEpochId: 'e1', owner: 'local',
  reason: 'eventual', ...o });
// A git reference-transaction request for a protected v2 ref: the fields the installed hook passes,
// carrying the whole certified-promotion binding and the promotion's own sha/from for old/new.
const mainUpdate = (o = {}) => ({ ref: 'refs/heads/main', oldOid: 'a'.repeat(40), newOid: 'b'.repeat(40),
  epochId: 'e1', generation: 1, certificateDigest: 'c'.repeat(64), promotionToken: 'd'.repeat(64), ...o });

describe('publication policy v2 — ControlV2 schema', () => {
  test('a v2 control is exactly the v1 keys plus integration, and every key is required', () => {
    const { validateControl } = require('../lib/landing/publication-policy');
    const v1 = publicationControl();
    const control = controlV2();
    assert.deepStrictEqual(Object.keys(control).sort(), [...Object.keys(v1), 'integration'].sort());
    assert.strictEqual(validateControl(control), control);
    for (const key of Object.keys(control)) {
      const copy = { ...control };
      delete copy[key];
      assert.throws(() => validateControl(copy), controlInvalid, `a v2 control missing ${key} must be refused`);
    }
  });

  test('rejects an integration record that is not exactly the v2 intent shape', () => {
    const { validateControl } = require('../lib/landing/publication-policy');
    const bad = [
      integrationV2({ mode: 'fast-forward' }), integrationV2({ mode: null }),
      integrationV2({ ref: 'main' }), integrationV2({ ref: 'refs/tags/v1' }), integrationV2({ ref: 'refs/heads/' }),
      integrationV2({ ref: 'refs/heads/ma in' }), integrationV2({ ref: 'refs/heads/a..b' }),
      integrationV2({ ref: 'refs/heads/.hidden' }), integrationV2({ ref: 'refs/heads/x.lock' }),
      integrationV2({ ref: 'refs/heads/ma\tin' }), integrationV2({ ref: 'refs/heads/a@{b}' }),
      integrationV2({ ref: 'refs/heads/fix~1' }), integrationV2({ ref: 'refs/heads/fix^x' }),
      integrationV2({ ref: 'refs/heads/fix:y' }), integrationV2({ ref: 'refs/heads/fix?y' }),
      integrationV2({ ref: 'refs/heads/fix*y' }), integrationV2({ ref: 'refs/heads/fix[y' }),
      integrationV2({ ref: 'refs/heads/fix\\y' }),
      integrationV2({ ref: 'refs/heads/dup', validatedRef: 'refs/heads/dup' }),
      integrationV2({ ref: 'refs/heads/release' }),
      integrationV2({ mode: 'integration-ref', ref: 'refs/heads/main' }),
      integrationV2({ validatedRef: 'refs/tags/validated' }),
      integrationV2({ generation: 0 }), integrationV2({ generation: 1.5 }), integrationV2({ generation: '1' }),
      integrationV2({ extra: 'x' }),
    ];
    for (const integration of bad) {
      assert.throws(() => validateControl(controlV2({ integration })), controlInvalid, JSON.stringify(integration));
    }
    for (const key of ['mode', 'ref', 'validatedRef', 'generation', 'intentId', 'expectedFrom', 'expectedTo']) {
      const integration = integrationV2();
      delete integration[key];
      assert.throws(() => validateControl(controlV2({ integration })), controlInvalid, `missing integration.${key}`);
    }
  });

  test('rejects a partial, zero or mixed-width integration intent', () => {
    const { validateControl } = require('../lib/landing/publication-policy');
    const bad = [
      integrationV2({ intentId: 'intent-1' }),
      integrationV2({ expectedFrom: 'a'.repeat(40), expectedTo: 'c'.repeat(40) }),
      integrationV2({ ...v2Intent, intentId: '' }),
      integrationV2({ ...v2Intent, expectedFrom: '0'.repeat(40) }),
      integrationV2({ ...v2Intent, expectedTo: '0'.repeat(40) }),
      integrationV2({ ...v2Intent, expectedTo: 'c'.repeat(64) }),
      integrationV2({ ...v2Intent, expectedTo: 'not-an-oid' }),
    ];
    for (const integration of bad) {
      assert.throws(() => validateControl(controlV2({ integration })), controlInvalid, JSON.stringify(integration));
    }
    assert.strictEqual(validateControl(controlV2({ integration: integrationV2(v2Intent) })).integration.intentId, 'intent-1');
  });

  test('binds promotion.generation to the integration generation', () => {
    const { validateControl } = require('../lib/landing/publication-policy');
    const matched = lockstepV2({ integration: integrationV2({ generation: 2 }), promotion: promotion({ generation: 2 }) });
    assert.strictEqual(validateControl(matched), matched);
    const stale = lockstepV2({ integration: integrationV2({ generation: 2 }), promotion: promotion({ generation: 1 }) });
    assert.throws(() => validateControl(stale), controlInvalid);
  });

  test('v1 records are untouched by the v2 schema', () => {
    const { validateControl } = require('../lib/landing/publication-policy');
    const v1 = publicationControl();
    assert.strictEqual(validateControl(v1), v1);
    assert.throws(() => validateControl(publicationControl({ integration: integrationV2() })), controlInvalid);
    assert.throws(() => validateControl(publicationControl({ controlVersion: 2 })), controlInvalid);
  });
});

describe('publication policy v2 — integration permission', () => {
  test('a request matching the recorded intent is allowed while open, holding and held', () => {
    const { assertIntegrationAllowed } = require('../lib/landing/publication-policy');
    const states = [controlV2Intent(), controlV2Intent({ publication: 'holding', promotion: null }),
      controlV2Intent({ publication: 'open', activeEpochId: null, owner: null, reason: null, promotion: null })];
    for (const control of states) {
      assert.deepStrictEqual(assertIntegrationAllowed(control, v2Request()), { legacy: false });
      assert.deepStrictEqual(assertIntegrationAllowed(control, v2Request({ ref: 'refs/heads/main' })), { legacy: false });
    }
    const integrationMode = controlV2Intent({ integration: integrationRef });
    assert.deepStrictEqual(assertIntegrationAllowed(integrationMode, v2Request({ ref: integrationRef.ref })), { legacy: false });
  });

  test('refuses a follower, an absent intent, a stale request and every non-v2 control', () => {
    const { assertIntegrationAllowed } = require('../lib/landing/publication-policy');
    publicationThrows(() => assertIntegrationAllowed(controlV2Intent({ publisherId: 'other' }), v2Request()), 'publisher_required');
    publicationThrows(() => assertIntegrationAllowed(controlV2Held(), v2Request()), 'integration_intent_required');
    publicationThrows(() => assertIntegrationAllowed(controlV2Intent(), null), 'publication_request_invalid');
    const wrong = { oldOid: 'd'.repeat(40), newOid: 'd'.repeat(64), generation: 2, intentId: 'intent-2' };
    for (const field of Object.keys(wrong)) {
      publicationThrows(() => assertIntegrationAllowed(controlV2Intent(), v2Request({ [field]: wrong[field] })), 'integration_stale');
    }
    publicationThrows(() => assertIntegrationAllowed(controlV2Intent(), v2Request({ ref: 'refs/heads/topic' })), 'integration_stale');
    publicationThrows(() => assertIntegrationAllowed(publicationControl(), v2Request()), 'integration_intent_required');
    publicationThrows(() => assertIntegrationAllowed(null, v2Request()), 'epoch_not_initialized');
    publicationThrows(() => assertIntegrationAllowed(undefined, v2Request()), 'epoch_not_initialized');
  });

  test('leaves the v2 control and the request untouched', () => {
    const { assertIntegrationAllowed } = require('../lib/landing/publication-policy');
    const control = controlV2Intent();
    const request = v2Request();
    const before = publicationSnapshot([control, request]);
    assertIntegrationAllowed(control, request);
    assert.deepStrictEqual(publicationSnapshot([control, request]), before);
  });
});

describe('publication policy v2 — certified publication', () => {
  test('an open, holding or uncertified v2 control never authorizes a push', () => {
    const { assertPublishAllowed, assertCertifiedPublishAllowed } = require('../lib/landing/publication-policy');
    publicationThrows(() => assertPublishAllowed(controlV2(), publicationRequest()), 'certificate_required');
    publicationThrows(() => assertPublishAllowed(controlV2({ publication: 'holding', activeEpochId: 'e1', owner: 'local', reason: 'eventual' }), publicationRequest()), 'publication_held');
    publicationThrows(() => assertPublishAllowed(controlV2Held({ promotion: null }), publicationRequest()), 'certificate_required');
    publicationThrows(() => assertPublishAllowed(controlV2(), { ...publicationRequest(), ...publicationIntent }), 'certificate_required');
    publicationThrows(() => assertCertifiedPublishAllowed(null, publicationRequest()), 'epoch_not_initialized');
    publicationThrows(() => assertCertifiedPublishAllowed(publicationControl(), publicationRequest()), 'certificate_required');
  });

  test('a certified v2 hold authorizes exactly the promotion intent', () => {
    const { assertPublishAllowed, assertCertifiedPublishAllowed } = require('../lib/landing/publication-policy');
    const control = controlV2Held();
    const request = { ...publicationRequest(), ...publicationIntent };
    assert.deepStrictEqual(assertPublishAllowed(control, request), { legacy: false });
    assert.deepStrictEqual(assertCertifiedPublishAllowed(control, request), { legacy: false });
    const wrong = { epochId: 'e2', generation: 2, certificateDigest: 'e'.repeat(64), promotionToken: 'e'.repeat(64), sha: 'c'.repeat(40) };
    for (const field of Object.keys(wrong)) {
      publicationThrows(() => assertPublishAllowed(control, { ...request, [field]: wrong[field] }), 'promotion_stale');
    }
    publicationThrows(() => assertPublishAllowed(controlV2Held({ publisherId: 'other' }), request), 'publisher_required');
    publicationThrows(() => assertPublishAllowed(control, publicationRequest({ remoteUrl: 'https://example.com/other.git' })), 'publication_target_mismatch');
    publicationThrows(() => assertPublishAllowed(control, publicationRequest({ sha: 'nope' })), 'publication_request_invalid');
  });
});

describe('publication policy v2 — main update dispatch', () => {
  test('optimistic main follows the integration intent, never the v1 freeze', () => {
    const { assertMainUpdateAllowed } = require('../lib/landing/publication-policy');
    const control = controlV2Intent();
    assert.strictEqual(control.integration.ref, `refs/heads/${control.target}`);
    assert.deepStrictEqual(assertMainUpdateAllowed(control, { ref: 'refs/heads/main', ...v2Request() }), { legacy: false });
    publicationThrows(() => assertMainUpdateAllowed(control, { ref: 'refs/heads/main', ...v2Request({ newOid: 'd'.repeat(40) }) }), 'integration_stale');
    // Held with a promotion but no recorded intent: refused as "no intent", never as the v1 freeze.
    publicationThrows(() => assertMainUpdateAllowed(controlV2Held(), publicationMainRequest()), 'integration_intent_required');
    assert.deepStrictEqual(assertMainUpdateAllowed(control, { ref: 'refs/heads/topic', ...v2Request() }), { legacy: false });
    // The validated ref is never the integration ref, so even here it takes the certified path.
    assert.deepStrictEqual(assertMainUpdateAllowed(control, mainUpdate({ ref: control.integration.validatedRef })), { legacy: false });
    publicationThrows(() => assertMainUpdateAllowed(control, mainUpdate({ ref: control.integration.validatedRef, certificateDigest: 'e'.repeat(64) })), 'promotion_stale');
  });

  test('integration-ref mode: the target ref moves only with the exact certified promotion', () => {
    const { assertMainUpdateAllowed } = require('../lib/landing/publication-policy');
    const control = controlV2Intent({ integration: integrationRef });
    // The integration ref itself still takes the intent path.
    assert.deepStrictEqual(assertMainUpdateAllowed(control, { ref: integrationRef.ref, ...v2Request() }), { legacy: false });
    assert.deepStrictEqual(assertMainUpdateAllowed(control, mainUpdate()), { legacy: false });
    assert.deepStrictEqual(assertMainUpdateAllowed(control, mainUpdate({ ref: integrationRef.validatedRef })), { legacy: false });
    for (const uncertified of [
      controlV2Intent({ integration: integrationRef, promotion: null }),
      controlV2Intent({ integration: integrationRef, publication: 'holding', promotion: null }),
      controlV2Intent({ integration: integrationRef, publication: 'open', activeEpochId: null, owner: null, reason: null, promotion: null }),
    ]) {
      for (const ref of ['refs/heads/main', integrationRef.validatedRef]) {
        publicationThrows(() => assertMainUpdateAllowed(uncertified, mainUpdate({ ref })), 'main_frozen');
      }
    }
    assert.deepStrictEqual(assertMainUpdateAllowed(control, mainUpdate({ ref: 'refs/heads/topic' })), { legacy: false });
  });

  test('integration-ref mode: every promotion binding is exact, and only the validated ref may be created', () => {
    const { assertMainUpdateAllowed } = require('../lib/landing/publication-policy');
    const control = controlV2Intent({ integration: integrationRef });
    const wrong = { oldOid: 'e'.repeat(40), newOid: 'e'.repeat(40), epochId: 'e2', generation: 2,
      certificateDigest: 'e'.repeat(64), promotionToken: 'e'.repeat(64) };
    for (const field of Object.keys(wrong)) {
      publicationThrows(() => assertMainUpdateAllowed(control, mainUpdate({ [field]: wrong[field] })), 'promotion_stale');
    }
    publicationThrows(() => assertMainUpdateAllowed(controlV2Intent({ integration: integrationRef, publisherId: 'other' }), mainUpdate()), 'publisher_required');
    // A non-null oldOid that is malformed or zero is never read as "the ref is absent".
    publicationThrows(() => assertMainUpdateAllowed(control, mainUpdate({ oldOid: '0'.repeat(40) })), 'publication_request_invalid');
    publicationThrows(() => assertMainUpdateAllowed(control, mainUpdate({ oldOid: 'nope' })), 'publication_request_invalid');
    // Creation: allowed for the validated ref only, and still bound to the whole promotion.
    assert.deepStrictEqual(assertMainUpdateAllowed(control, mainUpdate({ ref: integrationRef.validatedRef, oldOid: null })), { legacy: false });
    publicationThrows(() => assertMainUpdateAllowed(control, mainUpdate({ ref: integrationRef.validatedRef, oldOid: null, newOid: 'e'.repeat(40) })), 'promotion_stale');
    publicationThrows(() => assertMainUpdateAllowed(control, mainUpdate({ oldOid: null })), 'publication_request_invalid');
    assert.deepStrictEqual(assertMainUpdateAllowed(control, mainUpdate({ ref: 'refs/heads/topic', oldOid: null })), { legacy: false });
  });
});

// --- lib/landing/batch-selector.js — batch selection ---
//
// The PRODUCTION selector is exercised directly (no source-text assertions). The objective under test is the
// plan RANKING: largest admissible cardinality, then lower union cost, then deterministic FIFO order, over a
// bounded window (at most 16 root candidates and never more than 2x capacity) whose dependency closures may
// read further into the full durable snapshot. Nothing here claims global combinatorial optimality, and every
// count assertion is a work bound — no test measures elapsed time.

describe('batch-selector — bounded plan objective, pins and oversized groups', () => {
  const selTip = (n) => n.toString(16).padStart(40, '0');
  const selJob = (id, extra = {}) => ({
    id,
    tip: selTip(Number(id.replace(/\D/g, '')) || 1),
    dependsOn: [],
    priority: 'normal',
    bypasses: 0,
    manifest: null,
    ...extra,
  });
  const selDep = (jobId, n) => ({ jobId, tip: selTip(n) });
  const selOk = (head, job) => ({ head: `${head === null ? 'H' : head}>${job.id}`, conflicts: [] });
  const selMan = (key, median) => ({ complete: true, obligations: [{ key, kind: 'file', medianCpuSeconds: median }] });
  const selReady = (count, extra = {}) => {
    const jobs = [];
    for (let n = 1; n <= count; n += 1) {
      jobs.push(selJob(`j${String(n).padStart(2, '0')}`, typeof extra === 'function' ? extra(n) : extra));
    }
    return jobs;
  };
  const selRun = (jobs, capacity, extra = {}) =>
    require('../lib/landing/batch-selector').selectBatch({ jobs, capacity, preview: selOk, ...extra });
  const selPairs = (result) => result.deferred.map((entry) => `${entry.id}:${entry.reason}`);
  const selDefer = (result, id) => result.deferred.find((entry) => entry.id === id);

  test('six compatible ready jobs are all selected in ONE plan under the eight-job cap', () => {
    const result = selRun(selReady(6), 8);
    assert.strictEqual(result.selected.length, 6);
    assert.deepStrictEqual(result.selected, ['j01', 'j02', 'j03', 'j04', 'j05', 'j06']);
    assert.deepStrictEqual(result.deferred, []);
    assert.strictEqual(result.oversized, null);
    assert.strictEqual(result.optimizationLimited, false);
  });

  test('eight ready jobs fill the cap and only the ninth defers, with a typed reason', () => {
    const result = selRun(selReady(9), 8);
    assert.strictEqual(result.selected.length, 8);
    assert.strictEqual(new Set(result.selected).size, 8);
    assert.deepStrictEqual(selPairs(result), ['j09:capacity']);
  });

  test('the ordinary capacity default is eight when the caller passes none', () => {
    const result = require('../lib/landing/batch-selector').selectBatch({ jobs: selReady(10), preview: selOk });
    assert.strictEqual(result.selected.length, 8);
    assert.deepStrictEqual(selPairs(result), ['j09:capacity', 'j10:capacity']);
  });

  test('a dependency past the sixteen-root window is still a member, while the independent 17th is not admitted', () => {
    const jobs = selReady(24);
    jobs[0] = selJob('j01', { dependsOn: [selDep('j20', 20)] });
    const result = selRun(jobs, 8);
    assert.deepStrictEqual(result.selected.slice(0, 2), ['j20', 'j01']);
    assert.strictEqual(result.selected.length, 8);
    assert.strictEqual(result.deferred.some((entry) => entry.id === 'j20'), false);
    for (let n = 17; n <= 24; n += 1) {
      if (n === 20) continue;
      assert.strictEqual(selDefer(result, `j${n}`).reason, 'lookahead');
    }
  });

  test('an exact satisfied pin skips the dependency instead of selecting or re-integrating it', () => {
    const jobs = [{ ...selJob('j02'), dependsOn: [selDep('j01', 1)] }];
    const result = selRun(jobs, 8, { satisfiedPins: [{ jobId: 'j01', tip: selTip(1) }] });
    assert.deepStrictEqual(result.selected, ['j02']);
    assert.deepStrictEqual(result.deferred, []);
    assert.strictEqual(result.previewCount, 1);
  });

  test('a wrong satisfied tip is not satisfaction: the child defers and is never merged alone', () => {
    const jobs = [{ ...selJob('j02'), dependsOn: [selDep('j01', 1)] }];
    const result = selRun(jobs, 8, { satisfiedPins: [{ jobId: 'j01', tip: selTip(9) }] });
    assert.deepStrictEqual(result.selected, []);
    assert.deepStrictEqual(selPairs(result), ['j02:dependency_blocked']);
    assert.strictEqual(result.deferred[0].code, 'missing_dependency');
  });

  test('a pin for another revision does not mask a queued dependency whose tip matches the declaration', () => {
    const jobs = [{ ...selJob('j02'), dependsOn: [selDep('j01', 1)] }, selJob('j01', { tip: selTip(1) })];
    const result = selRun(jobs, 8, { satisfiedPins: [{ jobId: 'j01', tip: selTip(9) }] });
    assert.deepStrictEqual(result.selected, ['j01', 'j02']);
    assert.deepStrictEqual(selPairs(result), []);
  });

  test('a queued row pinned at its exact tip is reported satisfied rather than claimed as capacity', () => {
    const result = selRun(selReady(2), 8, { satisfiedPins: [{ jobId: 'j01', tip: selTip(1) }] });
    assert.deepStrictEqual(result.selected, ['j02']);
    assert.deepStrictEqual(selPairs(result), ['j01:satisfied']);
    assert.strictEqual(selDefer(result, 'j01').tip, selTip(1));
  });

  test('malformed pins, a bad tip and a duplicate jobId are refused', () => {
    const selectBatch = require('../lib/landing/batch-selector').selectBatch;
    const pinsOf = (satisfiedPins) => () => selectBatch({ jobs: selReady(1), capacity: 8, preview: selOk, satisfiedPins });
    assert.throws(pinsOf('j01'), TypeError);
    assert.throws(pinsOf([null]), TypeError);
    assert.throws(pinsOf([{ jobId: 'j01', tip: 'not-a-tip' }]), TypeError);
    assert.throws(pinsOf([{ jobId: 'j01', tip: selTip(1) }, { jobId: 'j01', tip: selTip(2) }]), TypeError);
  });

  test('a nine-member dependency group runs whole, in topological order, and is marked oversized', () => {
    const deps = [];
    for (let n = 2; n <= 9; n += 1) deps.push(selDep(`j${String(n).padStart(2, '0')}`, n));
    const jobs = [selJob('j01', { dependsOn: deps })].concat(selReady(9).slice(1), [selJob('j10')]);
    const result = selRun(jobs, 8);
    assert.deepStrictEqual(result.selected, ['j02', 'j03', 'j04', 'j05', 'j06', 'j07', 'j08', 'j09', 'j01']);
    assert.deepStrictEqual(result.oversized, { rootId: 'j01', requiredCapacity: 9 });
    assert.deepStrictEqual(selPairs(result), ['j10:capacity']);
  });

  test('an oversized group defers with its required capacity, then runs whole once it is the head', () => {
    const jobs = [
      selJob('j01'),
      { ...selJob('j02'), dependsOn: [selDep('j03', 3), selDep('j04', 4)] },
      selJob('j03'),
      selJob('j04'),
    ];
    const first = selRun(jobs, 2);
    assert.deepStrictEqual(first.selected, ['j01', 'j03']);
    assert.strictEqual(first.oversized, null);
    assert.strictEqual(selDefer(first, 'j02').reason, 'capacity');
    assert.strictEqual(selDefer(first, 'j02').requiredCapacity, 3);
    const alone = selRun([jobs[1]], 2, {
      satisfiedPins: [{ jobId: 'j03', tip: selTip(3) }, { jobId: 'j04', tip: selTip(4) }],
    });
    assert.deepStrictEqual(alone.selected, ['j02']);
  });

  test('a missing dependency defers its child while the batch refills with the other eligible jobs', () => {
    const jobs = [{ ...selJob('j01'), dependsOn: [selDep('j99', 99)] }, selJob('j02'), selJob('j03')];
    const result = selRun(jobs, 2);
    assert.deepStrictEqual(result.selected, ['j02', 'j03']);
    assert.deepStrictEqual(selPairs(result), ['j01:dependency_blocked']);
    assert.strictEqual(result.deferred[0].code, 'missing_dependency');
  });

  test('a dependency cycle blocks both roots, and a conflicting group is refilled from the window', () => {
    const cyclic = selRun([
      { ...selJob('j01'), dependsOn: [selDep('j02', 2)] },
      { ...selJob('j02'), dependsOn: [selDep('j01', 1)] },
    ], 2);
    assert.deepStrictEqual(cyclic.selected, []);
    assert.deepStrictEqual(cyclic.deferred.map((entry) => entry.code), ['dependency_cycle', 'dependency_cycle']);
    const refill = require('../lib/landing/batch-selector').selectBatch({
      jobs: selReady(3),
      capacity: 2,
      preview: (head, job) => ({ head: `${head === null ? 'H' : head}>${job.id}`, conflicts: job.id === 'j01' ? ['src/a.js'] : [] }),
    });
    assert.deepStrictEqual(refill.selected, ['j02', 'j03']);
    assert.deepStrictEqual(selPairs(refill), ['j01:conflict']);
    assert.deepStrictEqual(selDefer(refill, 'j01').paths, ['src/a.js']);
  });

  test('cardinality-first ranking keeps the three-member plan even though the two-member plan is much cheaper', () => {
    const jobs = [
      { ...selJob('j01'), manifest: selMan('A', 1) },
      { ...selJob('j02'), manifest: selMan('B', 100) },
      { ...selJob('j03'), manifest: selMan('A', 1) },
    ];
    const preview = (head, job) => {
      const next = head === null ? 'H' : head;
      if (job.id === 'j02' && next.includes('>j03')) return { head: `${next}>${job.id}`, conflicts: ['shared.js'] };
      return { head: `${next}>${job.id}`, conflicts: [] };
    };
    const result = require('../lib/landing/batch-selector').selectBatch({ jobs, capacity: 3, preview });
    assert.deepStrictEqual(result.selected, ['j01', 'j02', 'j03']);
    assert.strictEqual(result.strategy, 'fifo');
    assert.deepStrictEqual(result.cost, { unit: 'cpu-seconds', value: 101 });
  });

  test('a same-priority group with a job bypassed twice is selected before the younger optional group', () => {
    const jobs = [selJob('j01'), selJob('j02'), selJob('j03', { bypasses: 2 })];
    const result = selRun(jobs, 2);
    assert.deepStrictEqual(result.selected, ['j01', 'j03']);
    assert.deepStrictEqual(result.bypassed, ['j02']);
  });

  test('the same snapshot replays to the same plan and the preview work stays inside the derived bound', () => {
    const jobs = selReady(16, (n) => ({ bypasses: n % 5 === 0 ? 2 : 0 }));
    const first = selRun(jobs, 8);
    const second = selRun(jobs, 8);
    assert.deepStrictEqual(first, second);
    assert.strictEqual(first.optimizationLimited, false);
    // Derived bound: 2 * capacity * max(lookahead, largest dependency group).
    assert.strictEqual(first.previewBound, 2 * 8 * 16);
    assert.ok(first.previewCount <= 2 * 8 * 16, `previewCount ${first.previewCount} exceeds the bound`);
  });

  test('malformed preview results, thenables and a missing preview are refused', () => {
    const selectBatch = require('../lib/landing/batch-selector').selectBatch;
    assert.throws(() => selectBatch({ jobs: selReady(1), capacity: 1, preview: () => ({ head: '', conflicts: [] }) }), TypeError);
    assert.throws(() => selectBatch({ jobs: selReady(1), capacity: 1, preview: () => ({ head: 'h', conflicts: [null] }) }), TypeError);
    assert.throws(() => selectBatch({ jobs: selReady(1), capacity: 1, preview: () => Promise.resolve({ head: 'h', conflicts: [] }) }), TypeError);
    assert.throws(() => selectBatch({ jobs: selReady(1), capacity: 1 }), TypeError);
  });
});

// --- lib/landing/batch-selector.js — capacity compatibility, seed fairness and oversized evidence ---
//
// Three lead-review corrections, exercised against the PRODUCTION functions (no source-text assertions):
// (1) the ordinary window is 2x the CALLER's capacity, so a caller at 32/64 does not silently shrink to 16;
// (2) a same-priority job bypassed at least twice can never be starved by an older seed that would consume
//     the whole remaining capacity;
// (3) an over-capacity selection is admissible evidence only against an exact oversized proof.

describe('batch-selector — capacity-scaled window and unstarveable fairness mandate', () => {
  const fTip = (n) => n.toString(16).padStart(40, '0');
  const fJob = (id, extra = {}) => ({
    id,
    tip: fTip(Number(id.replace(/\D/g, '')) || 1),
    dependsOn: [],
    priority: 'normal',
    bypasses: 0,
    manifest: null,
    ...extra,
  });
  const fDep = (jobId, n) => ({ jobId, tip: fTip(n) });
  const fOk = (head, job) => ({ head: `${head === null ? 'H' : head}>${job.id}`, conflicts: [] });
  const fIds = (count) => {
    const ids = [];
    for (let n = 1; n <= count; n += 1) ids.push(`j${String(n).padStart(2, '0')}`);
    return ids;
  };
  const fRun = (jobs, capacity) => require('../lib/landing/batch-selector').selectBatch({ jobs, capacity, preview: fOk });
  const fPairs = (result) => result.deferred.map((entry) => `${entry.id}:${entry.reason}`);

  test('a caller with a 32-job window still fills 32 jobs: the window scales with capacity', () => {
    const result = fRun(fIds(33).map((id) => fJob(id)), 32);
    assert.strictEqual(result.selected.length, 32);
    assert.deepStrictEqual(result.selected, fIds(32));
    assert.strictEqual(result.previewCount, 32);
  });

  test('a caller with a 64-job window still fills 64 jobs', () => {
    const result = fRun(fIds(128).map((id) => fJob(id)), 64);
    assert.strictEqual(result.selected.length, 64);
    assert.deepStrictEqual(result.selected, fIds(64));
  });

  test('at capacity 32 the 33rd job defers for capacity, never for lookahead', () => {
    const result = fRun(fIds(33).map((id) => fJob(id)), 32);
    assert.deepStrictEqual(fPairs(result), ['j33:capacity']);
  });

  test('a capacity-1 batch cannot starve a same-priority job bypassed twice', () => {
    const result = fRun([fJob('j01'), fJob('j02', { bypasses: 2 })], 1);
    assert.deepStrictEqual(result.selected, ['j02']);
    assert.deepStrictEqual(fPairs(result), ['j01:capacity']);
    assert.deepStrictEqual(result.bypassed, ['j01']);
  });

  test('an eight-job dependency seed cannot starve a same-priority job bypassed twice', () => {
    const deps = [];
    for (let n = 2; n <= 8; n += 1) deps.push(fDep(`j${String(n).padStart(2, '0')}`, n));
    const jobs = [fJob('j01', { dependsOn: deps })].concat(fIds(8).slice(1).map((id) => fJob(id)), [fJob('j09', { bypasses: 2 })]);
    const result = fRun(jobs, 8);
    assert.strictEqual(result.selected[0], 'j09');
    assert.strictEqual(result.selected.length, 8);
    assert.strictEqual(result.deferred.some((entry) => entry.id === 'j09'), false);
  });

  test('an older seed keeps its place while the mandatory group still fits beside it', () => {
    const result = fRun([fJob('j01'), fJob('j02', { bypasses: 2 }), fJob('j03')], 4);
    assert.deepStrictEqual(result.selected.slice(0, 2), ['j01', 'j02']);
  });
});

describe('batch-evidence — over-capacity selection requires an exact oversized proof', () => {
  const evJob = (id) => ({ id, tip: 'a'.repeat(40), priority: 'normal', state: 'queued', revision: 1, dependsOn: [], conflictPreview: null });
  const evInput = ({ order, selected, capacity, oversized }) => ({
    selectionId: 'sel-1',
    attempt: 1,
    targetTip: null,
    capacity,
    jobsById: new Map(order.map((id) => [id, evJob(id)])),
    order,
    selected,
    runnable: order,
    excluded: [],
    ...(oversized === undefined ? {} : { oversized }),
  });
  const evBuild = (input) => require('../lib/landing/batch-evidence').buildSelectionEvidence(input);
  const proofOf = (rootId, requiredCapacity) => ({ rootId, requiredCapacity });

  test('an exact oversized proof admits the whole group and is recorded on the row', () => {
    const row = evBuild(evInput({
      order: ['j01', 'j02', 'j03'],
      selected: ['j01', 'j02', 'j03'],
      capacity: 2,
      oversized: proofOf('j01', 3),
    }));
    assert.deepStrictEqual(row.selected, ['j01', 'j02', 'j03']);
    assert.strictEqual(row.capacity, 2);
    assert.deepStrictEqual(row.oversized, { rootId: 'j01', requiredCapacity: 3 });
  });

  test('an ordinary row keeps its exact shape: no oversized key and no widened capacity', () => {
    const row = evBuild(evInput({ order: ['j01', 'j02'], selected: ['j01', 'j02'], capacity: 2 }));
    assert.deepStrictEqual(row.selected, ['j01', 'j02']);
    assert.strictEqual(Object.hasOwn(row, 'oversized'), false);
  });

  test('an over-capacity selection with no proof is refused', () => {
    assert.throws(() => evBuild(evInput({ order: ['j01', 'j02', 'j03'], selected: ['j01', 'j02', 'j03'], capacity: 2 })), TypeError);
  });

  test('a proof whose count is not the exact selection, or is not oversized, is refused', () => {
    const selected = ['j01', 'j02', 'j03'];
    const order = ['j01', 'j02', 'j03'];
    // One more than the selection: the proof must describe THIS selection.
    assert.throws(() => evBuild(evInput({ order, selected, capacity: 2, oversized: proofOf('j01', 4) })), TypeError);
    // A count that is not larger than the capacity is not an oversized group at all.
    assert.throws(() => evBuild(evInput({ order, selected, capacity: 3, oversized: proofOf('j01', 3) })), TypeError);
    // In-capacity selection carrying a proof that claims a bigger group.
    assert.throws(() => evBuild(evInput({ order: ['j01', 'j02'], selected: ['j01', 'j02'], capacity: 2, oversized: proofOf('j01', 3) })), TypeError);
  });

  test('a proof whose root is not one of the selected jobs is refused', () => {
    assert.throws(() => evBuild(evInput({
      order: ['j01', 'j02', 'j03'],
      selected: ['j01', 'j02', 'j03'],
      capacity: 2,
      oversized: proofOf('j09', 3),
    })), TypeError);
  });

  test('malformed proofs are refused rather than read as a capacity bypass', () => {
    const base = { order: ['j01', 'j02', 'j03'], selected: ['j01', 'j02', 'j03'], capacity: 2 };
    assert.throws(() => evBuild(evInput({ ...base, oversized: 'oversized' })), TypeError);
    assert.throws(() => evBuild(evInput({ ...base, oversized: proofOf('', 3) })), TypeError);
    assert.throws(() => evBuild(evInput({ ...base, oversized: proofOf('j01', 2.5) })), TypeError);
    assert.throws(() => evBuild(evInput({ ...base, oversized: proofOf('j01', 0) })), TypeError);
  });
});

// --- the ASYNC preview adapter ----------------------------------------------------------
// (The real-Git cases that use
// it are tests-integration/landing-queue-abuse.test.js.) Pure: no repository, no clock, no runner —
// the adapter's whole contract is that the plan heuristic stays synchronous and single-sourced, that
// exactly one real preview effect happens per unresolved pair, and that only the adapter's own private
// sentinel is swallowed.
describe('selectBatchAsync — the async preview adapter', () => {
  const { selectBatch, selectBatchAsync } = require('../lib/landing/batch-selector');

  const hex = (n) => n.toString(16).padStart(40, '0');
  const row = (n, extra = {}) => ({
    id: `j${String(n).padStart(2, '0')}`, tip: hex(n), revision: n, priority: 'normal', dependsOn: [], bypasses: 0, manifest: null, ...extra,
  });
  const rows = (count) => { const out = []; for (let n = 1; n <= count; n += 1) out.push(row(n)); return out; };
  const previewResult = (head, job) => ({ head: `${head === null ? 'H' : head}>${job.id}`, conflicts: [] });
  test('a promise barrier holds the first preview, and the rest resolve causally', async () => {
    const jobs = rows(4);
    const effects = [];
    let release = null;
    let pendingCount = 0;
    const pending = selectBatchAsync({
      jobs,
      capacity: 4,
      preview: (head, job) => {
        effects.push(`${head === null ? 'null' : head}>${job.id}`);
        // The FIRST pair is held behind the barrier; every later pair resolves on its own, so the
        // driver never polls the event loop and has no round cap.
        if (release === null) {
          pendingCount += 1;
          return new Promise((resolve) => {
            release = () => { pendingCount -= 1; resolve(previewResult(head, job)); };
          });
        }
        return Promise.resolve(previewResult(head, job));
      },
    });
    // Synchronous by construction: the adapter's first iteration calls the preview before its first
    // await, so exactly one pair is in flight and nothing resolves until the barrier releases it.
    assert.deepStrictEqual(effects, ['null>j01'], 'exactly one preview effect is in flight');
    assert.strictEqual(pendingCount, 1, 'exactly one preview is pending before the release');
    release();
    const plan = await pending;
    const sync = selectBatch({ jobs, capacity: 4, preview: (head, job) => previewResult(head, job) });
    assert.deepStrictEqual(plan.selected, sync.selected, 'identical decisions for identical results');
    assert.deepStrictEqual(plan.deferred, sync.deferred);
    assert.strictEqual(plan.previewCount, effects.length, 'the reported count is the real effect count');
    assert.strictEqual(new Set(effects).size, effects.length, 'each pair is previewed at most once');
  });

  test('the shared budget is respected, and the last replay\'s count is never reported', async () => {
    const jobs = rows(33);
    const seen = new Set();
    const plan = await selectBatchAsync({
      jobs,
      capacity: 2,
      preview: async (head, job) => { seen.add(`${head === null ? 'null' : head}>${job.id}`); return previewResult(head, job); },
    });
    assert.ok(plan.previewCount <= plan.previewBound, `${plan.previewCount} <= ${plan.previewBound}`);
    assert.strictEqual(seen.size, plan.previewCount, 'the plan count is the real effect count');
    assert.ok(Array.isArray(plan.selected));
  });

  test('only the private sentinel is caught: rejections and malformed results propagate', async () => {
    const boom = new Error('source rejected');
    await assert.rejects(
      () => selectBatchAsync({ jobs: rows(2), capacity: 2, preview: async () => { throw boom; } }),
      (error) => error === boom,
    );
    await assert.rejects(
      () => selectBatchAsync({ jobs: rows(2), capacity: 2, preview: async () => ({ head: '', conflicts: [] }) }),
      /preview head must be a non-empty string/,
    );
    await assert.rejects(() => selectBatchAsync({ jobs: rows(2), capacity: 2 }), /preview must be a function/);
  });

  test('the synchronous API is untouched by the adapter', () => {
    const sync = selectBatch({ jobs: rows(3), capacity: 3, preview: (head, job) => previewResult(head, job) });
    assert.deepStrictEqual(sync.selected, ['j01', 'j02', 'j03']);
    assert.deepStrictEqual(Object.keys(sync).sort(), [
      'bypassed', 'cost', 'deferred', 'optimizationLimited', 'oversized', 'previewBound', 'previewCount', 'selected', 'strategy',
    ]);
    assert.strictEqual(typeof selectBatchAsync, 'function');
  });
});

describe('urgent priority requests reach the whole live train', () => {
  function priorityWorld(t) {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const state = require('../lib/landing/state');
    const lease = require('../lib/landing/lease');
    const { createPriorityOps } = require('../lib/landing/queue-priority');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-batch-priority-'));
    const owner = lease.claim(root, { jobId: 'a' });
    lease.heartbeat(root, owner.token, { jobIds: ['a', 'b'] });
    // Process liveness has its own lease tests; this decision must not depend on host speed.
    t.mock.method(lease, 'isDead', () => false);
    t.after(() => { lease.release(root, owner.token); fs.rmSync(root, { recursive: true, force: true }); });
    const rows = new Map(['a', 'b'].map((id, index) => [id, {
      id, state: 'in_progress', priority: index ? 'normal' : 'high', preemptions: 0,
      batch: { id: 'train-one', members: ['a', 'b'], attempt: 1, index }, stopRequest: null,
    }]));
    rows.set('urgent-next', { id: 'urgent-next', state: 'queued', priority: 'urgent' });
    const writes = [];
    const ops = createPriorityOps({
      readJob: (_, id) => rows.has(id) ? structuredClone(rows.get(id)) : null,
      readQueue: () => ({ order: [...rows.keys()] }),
      writeJob: (_, row) => {
        assert.ok(fs.existsSync(state.mutexPath(root)), 'all member requests use the same queue mutex');
        rows.set(row.id, structuredClone(row)); writes.push(row.id);
      },
      writeQueue: () => assert.fail('a stop request does not change queue order'),
      appendMetric: () => assert.fail('a request is not a completed preemption or priority change'),
      sortOrder: order => order, priorityOf: row => row.priority || 'normal',
      nowIso: () => '2026-11-12T00:00:00.000Z',
      TERMINAL_STATES: ['landed', 'failed', 'blocked', 'canceled'], PRIORITIES: ['normal', 'high', 'urgent'],
    });
    return { rows, writes, root, lease, owner, request: id => ops.requestPreemptFor(root, id || 'urgent-next', {
      by: { session: 'priority-regression' }, reason: 'repair the target',
    }) };
  }

  test('a two-member lower-priority train becomes abortable, without touching a queued half', (t) => {
    const w = priorityWorld(t);
    for (const id of ['a', 'b']) w.rows.get(id).batch.members.push('queued-half');
    w.rows.set('queued-half', { id: 'queued-half', state: 'queued', priority: 'urgent', preemptions: 1 });
    assert.strictEqual(w.request(), 'requested');
    assert.strictEqual(shouldAbortTrain([...w.rows.values()]), true, 'the real train heartbeat can now stop');
    assert.deepStrictEqual(w.writes, ['a', 'b']);
    for (const id of ['a', 'b']) assert.strictEqual(w.rows.get(id).stopRequest.forJob, 'urgent-next');
    assert.ok(!w.rows.get('queued-half').stopRequest);
    assert.ok(!w.rows.get('urgent-next').stopRequest);
  });

  for (const [label, peer, expected] of [
    ['urgent peer', { priority: 'urgent' }, 'not_lower'],
    ['already preempted peer', { preemptions: 1 }, 'already_preempted'],
    ['canceled peer', { stopRequest: CANCEL }, 'already_requested'],
    ['different preempt owner', { stopRequest: { ...PREEMPT, forJob: 'other-urgent' } }, 'already_requested'],
  ]) {
    test(`${label} protects every member from a partial request`, (t) => {
      const w = priorityWorld(t);
      Object.assign(w.rows.get('b'), peer);
      const before = structuredClone([...w.rows]);
      assert.strictEqual(w.request(), expected);
      assert.deepStrictEqual([...w.rows], before);
      assert.deepStrictEqual(w.writes, []);
    });
  }

  test('a matching legacy partial request is completed once, without overwriting its author', (t) => {
    const w = priorityWorld(t);
    const earlier = { ...PREEMPT, forJob: 'urgent-next', by: { session: 'original-author' } };
    w.rows.get('a').stopRequest = earlier;
    assert.strictEqual(w.request(), 'requested');
    assert.deepStrictEqual(w.rows.get('a').stopRequest, earlier);
    assert.strictEqual(shouldAbortTrain([...w.rows.values()]), true);
    assert.deepStrictEqual(w.writes, ['b']);
    assert.strictEqual(w.request(), 'already_requested');
    assert.deepStrictEqual(w.writes, ['b']);
  });

  for (const missing of ['job', 'matching-batch', 'lease-membership']) {
    test(`unknown ${missing} cannot authorize a partial batch stop`, (t) => {
      const w = priorityWorld(t);
      if (missing === 'job') w.rows.delete('b');
      if (missing === 'matching-batch') w.rows.get('b').batch.id = 'different-train';
      if (missing === 'lease-membership') w.lease.heartbeat(w.root, w.owner.token, { jobIds: ['a'] });
      const before = structuredClone([...w.rows]);
      assert.strictEqual(w.request(), 'runner_cannot_stop');
      assert.deepStrictEqual([...w.rows], before);
      assert.deepStrictEqual(w.writes, []);
    });
  }

  test('an urgent member cannot stop its own train', (t) => {
    const w = priorityWorld(t);
    w.rows.get('a').priority = 'urgent';
    assert.strictEqual(w.request('a'), 'not_running');
    assert.deepStrictEqual(w.writes, []);
  });

  test('the existing singleton contract does not require batch metadata on an older lease', (t) => {
    const w = priorityWorld(t);
    w.rows.delete('b'); delete w.rows.get('a').batch;
    const record = w.lease.read(w.root);
    delete record.jobIds;
    require('../lib/landing/state').writeJsonAtomic(w.lease.leasePath(w.root), record);
    assert.strictEqual(w.request(), 'requested');
    assert.strictEqual(shouldAbortTrain([...w.rows.values()]), true);
    assert.deepStrictEqual(w.writes, ['a']);
  });
});
