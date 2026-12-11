'use strict';

// Signed prompt provenance — the per-hop Ed25519 signature chain.
//
// WHAT IS UNDER TEST. The origin SIGNS the provenance stamp, each forwarder COUNTERSIGNS over the
// previous leg, and the receiver verifies every hop against the PINNED public member key of that
// machine's registry row. The covered components, the ±300 s window, and the refusal codes are
// fixed there (the refusal list includes the injected trust-boundary predicate, `untrusted`); the
// nonce cache records a `(keyid, nonce)` pair ONLY after a full successful verify.
//
// Record-only: nothing here is authority and nothing blocks — a failed sign returns the stamp
// unchanged, a failed verify is a VERDICT (never a throw), and the receiver keeps today's
// local/direct/relayed attestation either way.
//
// Test keys are minted into a THROWAWAY temp data dir per machine (env set in before(), restored
// in after()), so this file never reads or writes the real ~/.memda/data/peer-identity/member-ed25519.pem.
//
// Machine names are the neutral placeholders the repo's privacy rule asks for (laptop-a, desk-b, hub-c).

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const sign = require('../lib/prompt-origin-sign');
const peerIdentity = require('../lib/peer-identity');
const stampMod = require('../lib/prompt-origin-stamp');
const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
const { ensurePromptProvenanceSchema } = require('../lib/migrations/v81-prompt-provenance');
const {
  ensurePromptProvenanceSignedSchema, ensurePromptProvenanceSignedColumns, SIGNED_COLUMNS,
} = require('../lib/migrations/v83-prompt-provenance-signed');

// The three machines of the example chain: laptop-a is the ORIGIN (the owner's socket ends
// there), desk-b re-forwards, hub-c is the receiving box that verifies.
const A = 'laptop-a';
const B = 'desk-b';
const C = 'hub-c';

const OWNER_UI_AUTH = Object.freeze({ source: 'loopback', authenticated: true, isLoopback: true });
const TEXT = 'please run the acceptance suite';
const OTHER_TEXT = 'a different prompt entirely';
const SESSION = 'b7d20000-0000-4000-8000-0000000000c1';
const OTHER_SESSION = 'b7d20000-0000-4000-8000-0000000000c2';
const SUBMISSION = 'cm-1';

const _roots = [];
function _tempDataDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-sign-${label}-`));
  _roots.push(dir);
  return dir;
}

let DIR = null;
let KEY = null;

before(() => {
  DIR = { A: _tempDataDir('a'), B: _tempDataDir('b'), C: _tempDataDir('c') };
  KEY = {
    A: peerIdentity.loadMemberIdentity({ dataDir: DIR.A }).memberKey,
    B: peerIdentity.loadMemberIdentity({ dataDir: DIR.B }).memberKey,
    C: peerIdentity.loadMemberIdentity({ dataDir: DIR.C }).memberKey,
  };
});

after(() => {
  for (const dir of _roots) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: an already-removed temp dir needs no cleanup */ }
  }
});

// Every test starts from an empty nonce cache and zeroed counters (the module state is per-process).
beforeEach(() => { sign._resetSignStateForTests(); });

function _binding(overrides = {}) {
  return {
    targetSessionId: SESSION,
    textSha256: sourceTextSha256(TEXT),
    submissionId: SUBMISSION,
    ...overrides,
  };
}

// The example chain: A mints and signs, B countersigns. Returns the stamp C receives.
function _chainAB(opts = {}) {
  const minted = stampMod.mintOriginStamp({
    auth: OWNER_UI_AUTH, transportKind: 'ws', selfInstanceId: A, surfaceId: 'surface-a',
  });
  const signed = sign.signOriginStamp(minted, _binding(opts.binding), { dataDir: DIR.A, ...(opts.a || {}) });
  return sign.countersignOriginStamp(signed, { selfInstanceId: B }, { dataDir: DIR.B, ...(opts.b || {}) });
}

/** The production shape of `memberKeyOf`: instance id -> the PINNED member key of that machine. */
function _pinned(map) {
  return (keyid) => map[String(keyid || '')] || '';
}
const PINNED_AB = () => _pinned({ [A]: KEY.A, [B]: KEY.B });

/** What hub-c computes from the delivery it actually performed. */
function _receiverInput(overrides = {}) {
  return {
    targetSessionId: SESSION,
    textSha256: sourceTextSha256(TEXT),
    submissionId: SUBMISSION,
    memberKeyOf: PINNED_AB(),
    deliveringPeerId: B,
    ...overrides,
  };
}

// ── the chain verifies on C only against A's AND B's pinned keys ─────────────────────────

test('A→B→C verifies on C when both hops carry a signature over the pinned keys', () => {
  const chain = _chainAB();
  assert.deepEqual(chain.hops, [A, B]);
  assert.equal(chain.sigs.length, 2, 'one signature per hop');
  assert.deepEqual(chain.sigs.map((entry) => entry.keyid), [A, B]);
  assert.deepEqual(chain.binding, _binding());
  assert.ok(chain.sigs[0].sig.length > 0);
  assert.ok(chain.sigs[1].sig.length > 0, 'the countersignature covers the previous leg');
  assert.notEqual(chain.sigs[0].nonce, chain.sigs[1].nonce, 'each hop uses its own nonce');

  assert.deepEqual(sign.verifyOriginChain(chain, _receiverInput()), { ok: true });
});

test('a wrong or absent pinned key for EITHER hop refuses the whole chain', () => {
  const chain = _chainAB();

  // A's pinned key is right, B's is a different machine's -> the second signature does not verify.
  assert.deepEqual(
    sign.verifyOriginChain(chain, _receiverInput({ memberKeyOf: _pinned({ [A]: KEY.A, [B]: KEY.C }) })),
    { ok: false, code: 'bad_sig' },
  );
  // A's pinned key is a different machine's -> the first (origin) signature does not verify.
  assert.deepEqual(
    sign.verifyOriginChain(chain, _receiverInput({ memberKeyOf: _pinned({ [A]: KEY.C, [B]: KEY.B }) })),
    { ok: false, code: 'bad_sig' },
  );
  // B has no pinned key at all: refused before any crypto runs.
  assert.deepEqual(
    sign.verifyOriginChain(chain, _receiverInput({ memberKeyOf: _pinned({ [A]: KEY.A }) })),
    { ok: false, code: 'unknown_key' },
  );
  assert.deepEqual(
    sign.verifyOriginChain(chain, _receiverInput({ memberKeyOf: _pinned({}) })),
    { ok: false, code: 'unknown_key' },
  );

  // A single-hop chain (A signed, A delivered) is valid on its own — the chain is per-hop, not fixed.
  const oneHop = sign.signOriginStamp(
    stampMod.mintOriginStamp({ auth: OWNER_UI_AUTH, transportKind: 'ws', selfInstanceId: A }),
    _binding(), { dataDir: DIR.A },
  );
  assert.deepEqual(
    sign.verifyOriginChain(oneHop, _receiverInput({ memberKeyOf: _pinned({ [A]: KEY.A }), deliveringPeerId: A })),
    { ok: true },
  );
});

// ── every refusal code, in the order the module documents ────────────────────────────────

test('malformed: a shape this module did not produce, decided before any crypto', () => {
  const chain = _chainAB();
  const input = _receiverInput();
  for (const bad of [
    null, undefined, 'a stamp', 42, true, [], {}, { v: 1 },
    { ...chain, v: 2 },
    { ...chain, hops: [] },
    { ...chain, sigs: [] },
    { ...chain, sigs: [chain.sigs[0]] },                    // sigs.length !== hops.length
    { ...chain, binding: null },
    { ...chain, binding: { targetSessionId: 1, textSha256: 'x' } },
    { ...chain, hops: ['laptop-a', 7], sigs: chain.sigs },
    { ...chain, sigs: [chain.sigs[0], { keyid: B, nonce: 'n' }] },
    { ...chain, sigs: [chain.sigs[0], { ...chain.sigs[1], nonce: '' }] },
    { ...chain, sigs: [chain.sigs[0], { ...chain.sigs[1], sig: '' }] },
    { ...chain, sigs: [chain.sigs[0], { ...chain.sigs[1], created: 'not-a-number' }] },
  ]) {
    assert.deepEqual(sign.verifyOriginChain(bad, input), { ok: false, code: 'malformed' },
      `malformed: ${String(JSON.stringify(bad)).slice(0, 60)}`);
  }
});

test('chain: a removed, reordered, duplicated or mis-delivered hop is refused', () => {
  const chain = _chainAB();

  // The hop list must start at the surface machine that minted the stamp.
  assert.deepEqual(
    sign.verifyOriginChain({ ...chain, surfaceMachine: B }, _receiverInput()),
    { ok: false, code: 'chain' },
  );
  // A signature whose keyid is not its own hop.
  assert.deepEqual(
    sign.verifyOriginChain({ ...chain, sigs: [chain.sigs[0], { ...chain.sigs[1], keyid: A }] }, _receiverInput()),
    { ok: false, code: 'chain' },
  );
  // No machine may appear twice in one path.
  assert.deepEqual(
    sign.verifyOriginChain(
      { ...chain, hops: [A, A], sigs: [chain.sigs[0], { ...chain.sigs[1], keyid: A }] },
      _receiverInput(),
    ),
    { ok: false, code: 'chain' },
  );
  // The last hop must be the machine the frame actually arrived from (the delivering link's peer).
  assert.deepEqual(
    sign.verifyOriginChain({ ...chain, hops: [A], sigs: [chain.sigs[0]] }, _receiverInput()),
    { ok: false, code: 'chain' },
  );
  assert.deepEqual(
    sign.verifyOriginChain(chain, _receiverInput({ deliveringPeerId: C })),
    { ok: false, code: 'chain' },
  );
  // A reversed path reorders the hops without reordering the signatures.
  assert.deepEqual(
    sign.verifyOriginChain(
      { ...chain, hops: [B, A], sigs: [{ ...chain.sigs[0], keyid: B }, { ...chain.sigs[1], keyid: A }] },
      _receiverInput({ deliveringPeerId: A }),
    ),
    { ok: false, code: 'chain' },
  );
});

test('a missing or empty delivering peer is a `chain` refusal, never a skip', () => {
  const chain = _chainAB();
  // Earlier this skipped the last-hop check when the receiver named no delivering peer; now it is a
  // refusal, so `ok:true` always means the last signer WAS the authenticated delivering link (the
  // trust-boundary exception can then trust it). An absent key and an explicit null/'' are the same refusal.
  const withoutKey = _receiverInput();
  delete withoutKey.deliveringPeerId;
  for (const input of [
    withoutKey,
    { ..._receiverInput(), deliveringPeerId: undefined },
    { ..._receiverInput(), deliveringPeerId: null },
    { ..._receiverInput(), deliveringPeerId: '' },
  ]) {
    assert.deepEqual(sign.verifyOriginChain(chain, input), { ok: false, code: 'chain' });
  }
});

test('binding: a chain captured for another session, text or submission is refused', () => {
  const chain = _chainAB();
  assert.deepEqual(
    sign.verifyOriginChain(chain, _receiverInput({ targetSessionId: OTHER_SESSION })),
    { ok: false, code: 'binding' },
  );
  assert.deepEqual(
    sign.verifyOriginChain(chain, _receiverInput({ textSha256: sourceTextSha256(OTHER_TEXT) })),
    { ok: false, code: 'binding' },
  );
  assert.deepEqual(
    sign.verifyOriginChain(chain, _receiverInput({ submissionId: 'cm-other' })),
    { ok: false, code: 'binding' },
  );
  // An absent submission id on EITHER side is a legible mismatch, never a wildcard (`''` === `''`).
  const blank = _chainAB({ binding: { submissionId: '' } });
  assert.deepEqual(sign.verifyOriginChain(blank, _receiverInput({ submissionId: '' })), { ok: true });
  assert.deepEqual(
    sign.verifyOriginChain(blank, _receiverInput({ submissionId: SUBMISSION })),
    { ok: false, code: 'binding' },
  );
});

test('stale: a signature created outside ±300 s of the receiver clock is refused', () => {
  const chain = _chainAB();
  const at = Date.now();
  // Inside the window (a little skew is normal): accepted.
  assert.deepEqual(sign.verifyOriginChain(chain, _receiverInput({ now: at + 250 * 1000 })), { ok: true });
  // Outside it, in both directions.
  assert.deepEqual(
    sign.verifyOriginChain(chain, _receiverInput({ now: at + 400 * 1000 })),
    { ok: false, code: 'stale' },
  );
  assert.deepEqual(
    sign.verifyOriginChain(chain, _receiverInput({ now: at - 400 * 1000 })),
    { ok: false, code: 'stale' },
  );
  // A signature whose own `created` is 400 s old is stale even though the delivery is "now".
  const old = _chainAB({ a: { now: at - 400 * 1000 }, b: { now: at - 400 * 1000 } });
  assert.deepEqual(sign.verifyOriginChain(old, _receiverInput({ now: at })), { ok: false, code: 'stale' });
});

test('bad_sig: a tampered signature or a mismatched key never verifies', () => {
  const chain = _chainAB();
  const tampered = {
    ...chain,
    sigs: [chain.sigs[0], { ...chain.sigs[1], sig: Buffer.from('not the signature').toString('base64') }],
  };
  assert.deepEqual(sign.verifyOriginChain(tampered, _receiverInput()), { ok: false, code: 'bad_sig' });

  // A signature lifted from ANOTHER chain for the same session does not verify over this one's hops.
  const other = _chainAB();
  assert.deepEqual(
    sign.verifyOriginChain({ ...chain, sigs: [{ ...chain.sigs[0], sig: other.sigs[0].sig }, chain.sigs[1]] }, _receiverInput()),
    { ok: false, code: 'bad_sig' },
  );
  // A key that is not an Ed25519 SPKI at all is an unknown key, not a crypto fault.
  assert.deepEqual(
    sign.verifyOriginChain(chain, _receiverInput({ memberKeyOf: () => 'not-a-key' })),
    { ok: false, code: 'unknown_key' },
  );
});

test('replay: the same (keyid, nonce) pair is accepted once, then refused', () => {
  const chain = _chainAB();
  assert.deepEqual(sign.verifyOriginChain(chain, _receiverInput()), { ok: true });
  assert.deepEqual(sign.verifyOriginChain(chain, _receiverInput()), { ok: false, code: 'replay' });
  // A DIFFERENT chain (fresh nonces) still verifies — the cache is per (keyid, nonce), not per machine.
  assert.deepEqual(sign.verifyOriginChain(_chainAB(), _receiverInput()), { ok: true });
  // ONE replayed leg refuses the WHOLE chain, even when every other leg is genuinely fresh (atomic).
  const replayed = _chainAB({ a: { nonce: chain.sigs[0].nonce } });
  assert.notEqual(replayed.sigs[1].nonce, chain.sigs[1].nonce, 'the second leg really is fresh');
  assert.deepEqual(sign.verifyOriginChain(replayed, _receiverInput()), { ok: false, code: 'replay' });
});

test('a failed verify NEVER burns a nonce', () => {
  const chain = _chainAB();
  // Every refusal below happens before the nonce is recorded, so the honest verify must still pass.
  assert.equal(sign.verifyOriginChain(chain, _receiverInput({ memberKeyOf: _pinned({ [A]: KEY.C, [B]: KEY.B }) })).code, 'bad_sig');
  assert.equal(sign.verifyOriginChain(chain, _receiverInput({ targetSessionId: OTHER_SESSION })).code, 'binding');
  assert.equal(sign.verifyOriginChain(chain, _receiverInput({ now: Date.now() + 400 * 1000 })).code, 'stale');
  assert.equal(sign.verifyOriginChain(chain, _receiverInput({ deliveringPeerId: C })).code, 'chain');
  assert.equal(sign.verifyOriginChain(chain, _receiverInput({ memberKeyOf: _pinned({}) })).code, 'unknown_key');
  assert.equal(sign.verifyOriginChain({ ...chain, sigs: [] }, _receiverInput()).code, 'malformed');
  assert.deepEqual(sign.verifyOriginChain(chain, _receiverInput()), { ok: true });

  // The counters name every refusal.
  const stats = sign.signStats();
  assert.equal(stats.bad_sig, 1);
  assert.equal(stats.binding, 1);
  assert.equal(stats.stale, 1);
  assert.equal(stats.chain, 1);
  assert.equal(stats.unknown_key, 1);
  assert.equal(stats.malformed, 1);
  assert.equal(stats.verified, 1);
});

test('verifyOriginChain never throws, whatever it is handed', () => {
  const hostile = [null, undefined, 0, '', 'x', true, {}, [], new Map()];
  for (const value of hostile) {
    let verdict = null;
    assert.doesNotThrow(() => { verdict = sign.verifyOriginChain(value, { memberKeyOf: () => '' }); });
    assert.equal(verdict.ok, false);
  }
  // A throwing `memberKeyOf` is an unknown key, never a thrown verify.
  const chain = _chainAB();
  assert.deepEqual(
    sign.verifyOriginChain(chain, _receiverInput({ memberKeyOf: () => { throw new Error('hostile resolver'); } })),
    { ok: false, code: 'unknown_key' },
  );
});

// ── the sign side refuses (and counts) rather than half-signing ─────────────────────────────────

test('sign: an unsigned refusal is counted, and the stamp is returned byte-identical', () => {
  const minted = stampMod.mintOriginStamp({ auth: OWNER_UI_AUTH, transportKind: 'ws', selfInstanceId: A });

  // No key holder named: a caller that forgot the data dir gets no signature (never the process default).
  assert.equal(sign.signOriginStamp(minted, _binding(), {}), minted);
  assert.equal(sign.signOriginStamp(minted, _binding(), { dataDir: '   ' }), minted);
  assert.equal(sign.signStats().sign_failed, 2);

  // A shape this module did not mint (two hops already) is not signed.
  const twoHops = { ...minted, hops: [A, B] };
  assert.equal(sign.signOriginStamp(twoHops, _binding(), { dataDir: DIR.A }), twoHops);
  // A countersign needs a chain to extend.
  assert.equal(sign.countersignOriginStamp(minted, { selfInstanceId: B }, { dataDir: DIR.B }), minted);
  assert.equal(sign.signStats().countersigned, 0);

  // A countersign that names no machine, or one already in the path, is refused.
  const signed = sign.signOriginStamp(minted, _binding(), { dataDir: DIR.A });
  assert.equal(sign.countersignOriginStamp(signed, { selfInstanceId: '' }, { dataDir: DIR.B }), signed);
  assert.equal(sign.countersignOriginStamp(signed, { selfInstanceId: A }, { dataDir: DIR.B }), signed);
  assert.equal(sign.countersignOriginStamp(signed, { selfInstanceId: B }, {}), signed);
  assert.equal(sign.signStats().countersigned, 0);
  assert.equal(sign.signStats().signed, 1);

  // The happy path is counted too, and the input is never mutated.
  const chained = sign.countersignOriginStamp(signed, { selfInstanceId: B }, { dataDir: DIR.B });
  assert.equal(sign.signStats().countersigned, 1);
  assert.deepEqual(signed.hops, [A], 'the origin-signed stamp is not mutated by the countersign');
  assert.deepEqual(chained.hops, [A, B]);
});

test('CTM_PROVENANCE_SIGN=0: no signing and no countersigning — exactly today\'s stamp', () => {
  const previous = process.env.CTM_PROVENANCE_SIGN;
  process.env.CTM_PROVENANCE_SIGN = '0';
  try {
    const minted = stampMod.mintOriginStamp({ auth: OWNER_UI_AUTH, transportKind: 'ws', selfInstanceId: A });
    const out = sign.signOriginStamp(minted, _binding(), { dataDir: DIR.A });
    assert.equal(out, minted, 'the stamp itself, unsigned');
    assert.equal(out.sigs, undefined);
    assert.equal(out.binding, undefined);

    const already = { ...minted, binding: _binding(), sigs: [{ keyid: A, created: 1, nonce: 'n', sig: 's' }] };
    assert.equal(sign.countersignOriginStamp(already, { selfInstanceId: B }, { dataDir: DIR.B }), already,
      'no countersignature is appended');

    // The off gate is not silent: both refusals are counted.
    const stats = sign.signStats();
    assert.equal(stats.disabled, 2);
    assert.equal(stats.signed, 0);
    assert.equal(stats.countersigned, 0);
  } finally {
    if (previous === undefined) delete process.env.CTM_PROVENANCE_SIGN;
    else process.env.CTM_PROVENANCE_SIGN = previous;
  }
});

// ── a failed verify records `relayed` and the prompt is STILL delivered ──────────────────

test('a failed verify records relayed + verify_code, and the row is written anyway', () => {
  const db = new Database(':memory:');
  ensurePromptProvenanceSchema({ getDb: () => db });
  const chain = _chainAB();
  // The receiver's own delivery values do not match what the origin signed -> refused.
  const verdict = sign.verifyOriginChain(chain, _receiverInput({ targetSessionId: OTHER_SESSION }));
  assert.deepEqual(verdict, { ok: false, code: 'binding' });

  // EXACTLY the payload lib/root-prompt-flow.js#recordDeliveredProvenance builds on a refusal.
  const payload = {
    ctmSessionId: SESSION,
    submissionId: SUBMISSION,
    textSha256: sourceTextSha256(TEXT),
    deliveryPath: 'ws-submit',
    transportKind: 'ws',
    auth: { source: 'machine-pool', authenticated: true, peerInstanceId: B },
    stamp: chain,
    queued: false,
    chainVerified: 0,
    verifyCode: verdict.code,
    selfInstanceId: C,
  };
  const row = stampMod.buildProvenanceRow(payload);
  assert.equal(row.attestation, 'relayed', 'today\'s verdict is kept: a refused chain is never authority');
  assert.equal(row.chain_verified, 0);
  assert.equal(row.verify_code, 'binding');
  assert.equal(row.surface_machine_id, A, 'the claimed owner surface still rides the row');
  assert.equal(row.label, 'owner-web@laptop-a');

  // The write itself is unconditional — a refusal never blocks or delays delivery.
  const result = stampMod.recordPromptProvenance(db, payload);
  assert.equal(result.label, 'owner-web@laptop-a');
  const stored = db.prepare('SELECT * FROM ctm_prompt_provenance').get();
  assert.equal(stored.attestation, 'relayed');
  assert.equal(stored.chain_verified, 0);
  assert.equal(stored.verify_code, 'binding');
  assert.equal(stampMod.readProvenanceRows(db, { sessionId: SESSION })[0].attestation, 'relayed',
    'the read path reports the STORED verdict when the chain did not verify');
  db.close();
});

test('the delivery call site records provenance unconditionally (source pin)', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'root-prompt-flow.js'), 'utf8');
  // The verdict feeds ONLY chainVerified/verifyCode + the counted refusal; the writer is called next
  // in the same block, outside any verdict branch.
  assert.match(source, /if \(verdict && verdict\.ok === true\) chainVerified = 1;/);
  assert.match(source, /reportFailure\(scope, 'provenance_chain_refused', verifyCode\);/);
  assert.match(source, /const pending = require\('\.\/agent-memory-bootstrap'\)\.recordPromptProvenance\(payload\);/);
  const verifyIndex = source.indexOf('sign.verifyOriginChain(stamp, {');
  const writeIndex = source.indexOf("recordPromptProvenance(payload)");
  assert.ok(verifyIndex > 0 && writeIndex > verifyIndex,
    'the row is written after the verify, never instead of it');

  // The phone lane's receiver does the same on the box side.
  const phoneSide = fs.readFileSync(
    path.join(__dirname, '..', 'lib', 'api', 'remote-sessions', 'parts', '01-functions.js'), 'utf8',
  );
  assert.match(phoneSide, /sign\.verifyOriginChain\(/);
  assert.match(phoneSide, /chainVerified,\n\s*verifyCode,/);
});

// ── the key is 0600, no key bytes ride a stamp or a row, and a signed row reads `signed` ──

test('the member key file is 0600 in a 0700 dir and never appears in a stamp or row', () => {
  const keyPath = peerIdentity.memberIdentityPath(DIR.A);
  assert.equal(fs.existsSync(keyPath), true, 'the signing key was minted');
  assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600, 'the private key is owner-read/write only');
  assert.equal(fs.statSync(path.dirname(keyPath)).mode & 0o777, 0o700, 'the key dir is owner-only');

  const pem = fs.readFileSync(keyPath, 'utf8');
  const keyBytes = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  assert.ok(keyBytes.length > 0, 'there really are private bytes to look for');

  const chain = _chainAB();
  assert.equal(JSON.stringify(chain).includes('PRIVATE KEY'), false);
  assert.equal(JSON.stringify(chain).replace(/\s+/g, '').includes(keyBytes), false,
    'no private key bytes ride the stamp');

  const db = new Database(':memory:');
  ensurePromptProvenanceSchema({ getDb: () => db });
  // v81 alone ships the pre-change shape; the writer is what ensures the two SIGNED columns (v83).
  const before = db.prepare('PRAGMA table_info(ctm_prompt_provenance)').all().map((row) => row.name);
  assert.equal(before.includes('chain_verified'), false);
  assert.equal(before.includes('verify_code'), false);

  stampMod.recordPromptProvenance(db, {
    ctmSessionId: SESSION,
    submissionId: SUBMISSION,
    textSha256: sourceTextSha256(TEXT),
    deliveryPath: 'ws-submit',
    transportKind: 'ws',
    auth: { source: 'machine-pool', authenticated: true, peerInstanceId: B },
    stamp: chain,
    chainVerified: 1,
    selfInstanceId: C,
  });
  const after = db.prepare('PRAGMA table_info(ctm_prompt_provenance)').all().map((row) => row.name);
  assert.ok(after.includes('chain_verified'), 'the v83 column exists after the write');
  assert.ok(after.includes('verify_code'), 'the second v83 column exists after the write');

  const stored = db.prepare('SELECT * FROM ctm_prompt_provenance').get();
  assert.equal(JSON.stringify(stored).replace(/\s+/g, '').includes(keyBytes), false,
    'no private key bytes ride the row');
  assert.equal(stored.verify_code, null, 'a verified chain carries no refusal code');

  // The read surfaces DERIVE `attestation:'signed'`; the stored column is untouched.
  assert.equal(stored.attestation, 'relayed');
  const rows = stampMod.readProvenanceRows(db, { sessionId: SESSION });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].attestation, 'signed');
  assert.equal(Object.prototype.hasOwnProperty.call(rows[0], 'chain_verified'), false,
    'the raw flag never leaves the reader');
  assert.equal(rows[0].label, 'owner-web@laptop-a');
  db.close();
});

test('the v83 ensure is idempotent and leaves a foreign schema alone', () => {
  assert.deepEqual(SIGNED_COLUMNS.map((column) => column.name), ['chain_verified', 'verify_code']);

  const db = new Database(':memory:');
  // No table yet: nothing to widen, and no throw.
  assert.equal(ensurePromptProvenanceSignedColumns(db), db);
  ensurePromptProvenanceSchema({ getDb: () => db });
  ensurePromptProvenanceSignedColumns(db);
  const once = db.prepare('PRAGMA table_info(ctm_prompt_provenance)').all().map((row) => row.name);
  ensurePromptProvenanceSignedColumns(db);
  assert.deepEqual(db.prepare('PRAGMA table_info(ctm_prompt_provenance)').all().map((row) => row.name), once,
    'a second pass writes nothing');
  assert.equal(once.filter((name) => name === 'chain_verified').length, 1);

  // The catalog form delegates to the same step, and both refuse a missing handle loudly.
  assert.doesNotThrow(() => ensurePromptProvenanceSignedSchema({ getDb: () => db }));
  assert.throws(() => ensurePromptProvenanceSignedSchema({}), TypeError);
  assert.throws(() => ensurePromptProvenanceSignedColumns(null), TypeError);
  db.close();
});

// ── the covered components are exactly seven, in order ───────────────────────────────────

test('the covered-component list is exactly the seven names, in order', () => {
  assert.deepEqual([...sign.COVERED_COMPONENTS], [
    '@stamp-v', '@target-session', '@text-sha256', '@submission-id', '@claim', '@hops', '@prev-sig',
  ]);
  assert.deepEqual(Object.keys(sign.VERIFY_CODES).sort(), [
    'BAD_SIG', 'BINDING', 'CHAIN', 'MALFORMED', 'REPLAY', 'STALE', 'UNKNOWN_KEY', 'UNTRUSTED',
  ]);
  assert.deepEqual(Object.values(sign.VERIFY_CODES).sort(), [
    'bad_sig', 'binding', 'chain', 'malformed', 'replay', 'stale', 'unknown_key', 'untrusted',
  ]);
  assert.equal(sign.STAMP_VERSION, 1);
  assert.equal(sign.SIGN_WINDOW_MS, 300 * 1000);
  assert.equal(sign.NONCE_TTL_MS, 600 * 1000);
  assert.equal(sign.NONCE_CACHE_MAX, 10 * 1000);
});

// ── the trust boundary — the injected `trustedHop` predicate ───────────────
//
// A chain authenticates a MACHINE, not the owner. When the caller supplies `trustedHop`, EVERY hop
// must be a machine this receiver trusts to speak for the owner; an unknown/untrusted relay member is
// refused `untrusted`. Absent the predicate the verify is byte-identical to before (the tests above all
// run without it, and none changes).

test('untrusted: absent the predicate the verify is unchanged; a predicate that trusts every hop also passes', () => {
  // Two separate chains: each consumed nonce is recorded, so re-verifying the SAME chain is a `replay`.
  assert.deepEqual(sign.verifyOriginChain(_chainAB(), _receiverInput()), { ok: true }, 'no predicate ⇒ exactly today');
  assert.deepEqual(
    sign.verifyOriginChain(_chainAB(), _receiverInput({ trustedHop: (id) => id === A || id === B })),
    { ok: true },
  );
  assert.equal(sign.signStats().untrusted, undefined, 'a passing verify never counts `untrusted`');
});

test('untrusted: an untrusted ORIGIN is refused `untrusted`, and the refusal is counted', () => {
  const chain = _chainAB();
  const verdict = sign.verifyOriginChain(chain, _receiverInput({ trustedHop: (id) => id === B }));
  assert.deepEqual(verdict, { ok: false, code: 'untrusted' });
  assert.equal(sign.signStats().untrusted, 1, 'counted like every other refusal code');
});

test('untrusted: an untrusted MIDDLE hop is refused `untrusted` (A→B→C, B pinned but untrusted)', () => {
  const minted = stampMod.mintOriginStamp({ auth: OWNER_UI_AUTH, transportKind: 'ws', selfInstanceId: A, surfaceId: 'surface-a' });
  const ab = sign.countersignOriginStamp(sign.signOriginStamp(minted, _binding(), { dataDir: DIR.A }), { selfInstanceId: B }, { dataDir: DIR.B });
  const abc = sign.countersignOriginStamp(ab, { selfInstanceId: C }, { dataDir: DIR.C });
  assert.deepEqual(abc.hops, [A, B, C]);
  const verdict = sign.verifyOriginChain(abc, {
    targetSessionId: SESSION,
    textSha256: sourceTextSha256(TEXT),
    submissionId: SUBMISSION,
    memberKeyOf: _pinned({ [A]: KEY.A, [B]: KEY.B, [C]: KEY.C }),
    deliveringPeerId: C,
    trustedHop: (id) => id === A || id === C, // B is a PINNED but untrusted relay member
  });
  assert.deepEqual(verdict, { ok: false, code: 'untrusted' });
});

test('untrusted: a THROWING predicate trusts nothing (fail closed), never a thrown verify', () => {
  const chain = _chainAB();
  let verdict = null;
  assert.doesNotThrow(() => {
    verdict = sign.verifyOriginChain(chain, _receiverInput({ trustedHop: () => { throw new Error('trust store unreadable'); } }));
  });
  assert.deepEqual(verdict, { ok: false, code: 'untrusted' });
});

test('untrusted: checked AFTER `chain` and BEFORE `binding`/crypto, so the boundary verdict wins', () => {
  // A wrong text hash (a `binding` fault) AND an untrusted origin: the trust boundary is decided first.
  const chain = _chainAB();
  assert.deepEqual(
    sign.verifyOriginChain(chain, _receiverInput({ textSha256: sourceTextSha256(OTHER_TEXT), trustedHop: () => false })),
    { ok: false, code: 'untrusted' },
  );
});
