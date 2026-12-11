'use strict';

// The exception: a submission whose ctm_prompt_provenance row is a
// FULLY VERIFIED owner signature chain is the owner's OWN prompt — the single authority exception
// names. This is the unit half: the REAL `verifyOriginChain` → REAL `recordPromptProvenance` →
// REAL `collectOwnerEvidence` → REAL `matchOwnerWordsRow` path, over a real cloned CTM schema
// (tests/helpers/temp-db.js) with REAL Ed25519 member keys minted under throwaway data dirs (never
// ~/.memda). No port, no server, no timers.
//
// The one rule under test: an entry earns `ownerDevice:true` from a signed chain ONLY when the verify
// returned ok AND the row claims the owner AND the row's attested_by is the last hop — every fallback
// must answer EXACTLY what the authority path answers when it is switched off.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDb = require('../tests/helpers/temp-db');
const sign = require('../lib/prompt-origin-sign');
const stampMod = require('../lib/prompt-origin-stamp');
const peerIdentity = require('../lib/peer-identity');
const { collectOwnerEvidence, provenanceAuthorityRowMatches } = require('../lib/owner-evidence-rows');
const {
  matchOwnerWordsRow, normalizeQuoteText, submissionTextHash,
} = require('../lib/program/owner-words-match');
const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');

// Made-up machine ids (privacy `terms`): the hub that mints + signs, and the box that receives.
const SURFACE = 'laptop-a';
const FORWARDER = 'desk-b';
const OWNER_UI_AUTH = Object.freeze({ source: 'loopback', authenticated: true, isLoopback: true });
// A SYNTHETIC stand-in for the owner's sentence — the words the match must accept once the chain
// proves the speaker. Invented here; no real session, quote or capture is used as a fixture.
const OWNER_TEXT = 'Please continue and restart the sample machines when they need it';
// One made-up instant and its ISO twin, so the transcript row and the ledger row share a clock.
const T0 = 1_800_000_000_000;
const T0_ISO = new Date(T0).toISOString();

// A throwaway data dir per machine holds that machine's REAL member key; a third holds the cloned CTM
// schema. Never the process default (~/.memda/data): every peer-identity call names its dataDir.
let dbDir; let keyDirSurface; let keyDirForwarder; let memberKeySurface; let memberKeyForwarder;
// The store handles, resolved the flip-aware way production resolves them (db.js#dbFor), so the fixture
// never assumes which domain file a table landed in.
let transcriptDb; let ledgerDb; let deviceDb; let provenanceDb;
let seq = 0;

before(() => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-provenance-authority-db-'));
  keyDirSurface = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-provenance-authority-surface-'));
  keyDirForwarder = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-provenance-authority-forwarder-'));
  const dbModule = require('../db');
  // One initDb for the whole file: the clone carries the current schema in every domain file.
  tempDb.cloneDb(dbDir, { dbModule });
  transcriptDb = dbModule.dbFor('conversation_text_items_v2');
  ledgerDb = dbModule.dbFor('ctm_remote_submissions');
  deviceDb = dbModule.dbFor('ctm_device_tokens');
  provenanceDb = dbModule.dbFor('ctm_prompt_provenance');
  // ctm_remote_submissions is created lazily by its own store, never by the migration ladder.
  require('../lib/remote-relay-store').ensureRemoteRelaySchema(ledgerDb);
  memberKeySurface = peerIdentity.loadMemberIdentity({ dataDir: keyDirSurface }).memberKey;
  memberKeyForwarder = peerIdentity.loadMemberIdentity({ dataDir: keyDirForwarder }).memberKey;
});

after(() => {
  try { require('../db').closeDb(); } catch { /* expected: best-effort teardown */ }
  for (const dir of [dbDir, keyDirSurface, keyDirForwarder]) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: a removed temp dir needs no cleanup */ }
  }
});

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────

function nextSession() {
  seq += 1;
  return `sess-wp8b-${seq}`;
}

/** The pinned-key map the receiver verifies against: `instanceId -> memberKey` for the two machines. */
function pinnedKeys() {
  return { [SURFACE]: memberKeySurface, [FORWARDER]: memberKeyForwarder };
}

/** A REAL one-hop signed chain minted by `SURFACE` (optionally countersigned by `FORWARDER`). */
function chainFor({ targetSessionId, textSha256, submissionId, now = T0 }) {
  const origin = stampMod.mintOriginStamp({ auth: OWNER_UI_AUTH, transportKind: 'ws', selfInstanceId: SURFACE });
  return sign.signOriginStamp(origin, { targetSessionId, textSha256, submissionId }, { dataDir: keyDirSurface, now });
}

/** The receiver's REAL verify, with only the caller-named inputs overridden. */
function verify(chain, { targetSessionId, textSha256, submissionId, ...overrides }) {
  return sign.verifyOriginChain(chain, {
    targetSessionId,
    textSha256,
    submissionId,
    memberKeyOf: (keyid) => pinnedKeys()[keyid] || '',
    now: T0,
    deliveringPeerId: SURFACE,
    ...overrides,
  });
}

/** Flip the first base64url character of a signature so it no longer verifies (keeps it well-formed). */
function flipSignature(sig) {
  return (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1);
}

/**
 * Write one delivered submission the way the box does: a human transcript row, its ledger entry, and the
 * provenance row built from the REAL verify verdict. `chain` rides the row for the claimed columns, so a
 * refused verify still records what the frame CLAIMED — only `chain_verified` distinguishes them.
 */
function seedSubmission({ sessionId, submissionId, text = OWNER_TEXT, chain, verdict, deliverPeer = SURFACE, atMs = T0 }) {
  transcriptDb.prepare(`INSERT INTO conversation_text_items_v2
      (stable_key, session_id, turn_id, kind, text, content_hash, provenance, provider, model,
       source_event_digest, provider_message_digest, created_at_ms)
      VALUES (?, ?, 'turn_1', 'user_prompt', ?, ?, 'human', 'claude', NULL, '', '', ?)`)
    .run(`k-${submissionId}`, sessionId, text, Buffer.alloc(32), atMs);
  transcriptDb.prepare('INSERT INTO conversation_item_placement_v2 (session_id, stable_key, position_key, visible) VALUES (?, ?, ?, 1)')
    .run(sessionId, `k-${submissionId}`, `p-${sessionId}`);
  ledgerDb.prepare(`INSERT INTO ctm_remote_submissions
      (message_id, session_id, device_id, message_type, text_hash, text_preview, status, result_json, attempts, created_at, updated_at)
      VALUES (?, ?, '', 'session.send_message', ?, ?, 'accepted_by_terminal', '{"source":"remote-api"}', 1, ?, ?)`)
    .run(submissionId, sessionId, submissionTextHash(text), text.slice(0, 240), atMs, atMs);
  ledgerDb.prepare('INSERT INTO ctm_remote_submission_text (message_id, text, created_at) VALUES (?, ?, ?)')
    .run(submissionId, text, atMs);
  stampMod.recordPromptProvenance(provenanceDb, {
    ctmSessionId: sessionId,
    submissionId,
    textSha256: sourceTextSha256(text),
    deliveredAtMs: atMs,
    deliveryPath: 'phone-forward',
    transportKind: 'ws',
    auth: Object.freeze({ source: 'machine-pool', authenticated: true, peerInstanceId: deliverPeer }),
    stamp: chain,
    selfInstanceId: FORWARDER,
    queued: false,
    chainVerified: verdict && verdict.ok ? 1 : 0,
    verifyCode: verdict && !verdict.ok ? verdict.code : undefined,
  });
}

/** A seeded submission whose chain VERIFIED: the one authority scenario, freshly keyed per call. */
function seedAuthorityScenario() {
  const sessionId = nextSession();
  const submissionId = `sub-${sessionId}`;
  const textSha256 = sourceTextSha256(OWNER_TEXT);
  const chain = chainFor({ targetSessionId: sessionId, textSha256, submissionId });
  const verdict = verify(chain, { targetSessionId: sessionId, textSha256, submissionId });
  assert.deepEqual(verdict, { ok: true }, 'the fixture chain must verify against the pinned key');
  seedSubmission({ sessionId, submissionId, chain, verdict });
  return { sessionId, submissionId };
}

function evidenceFor(sessionId, provenanceHandle = provenanceDb) {
  return collectOwnerEvidence(
    { transcriptDb, ledgerDb, programDb: null, deviceDb, provenanceDb: provenanceHandle },
    { sessionId, sinceMs: 0, nowMs: T0 + 1000 },
  );
}

function matchFor(evidence, text = OWNER_TEXT) {
  return matchOwnerWordsRow({
    transcriptRows: evidence.transcriptRows,
    programmaticSubmissions: evidence.programmaticSubmissions,
    quoteNorm: normalizeQuoteText(text),
  });
}

/** Run a thunk with CTM_PROVENANCE_AUTHORITY forced on/off, restoring the prior value. */
function withAuthorityFlag(on, fn) {
  const saved = process.env.CTM_PROVENANCE_AUTHORITY;
  process.env.CTM_PROVENANCE_AUTHORITY = on ? '1' : '0';
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_PROVENANCE_AUTHORITY;
    else process.env.CTM_PROVENANCE_AUTHORITY = saved;
  }
}

// ── the pure predicate: every conjunct is required ───────────────────────────────────────────────

test('provenanceAuthorityRowMatches requires the whole conjunction, and nothing less', () => {
  const sha = 'a'.repeat(64);
  const row = {
    ctm_session_id: 'sess-1', submission_id: 'sub-1', text_sha256: sha,
    claimed_actor: 'owner', attested_by: SURFACE, hops_json: JSON.stringify([SURFACE]), chain_verified: 1,
  };
  const id = { sessionId: 'sess-1', textSha256: sha, submissionId: 'sub-1' };
  assert.equal(provenanceAuthorityRowMatches(row, id), true, 'the satisfied row is authority');

  // chain_verified must be the verified verdict exactly.
  assert.equal(provenanceAuthorityRowMatches({ ...row, chain_verified: 0 }, id), false);
  assert.equal(provenanceAuthorityRowMatches({ ...row, chain_verified: null }, id), false);
  assert.equal(provenanceAuthorityRowMatches({ ...row, chain_verified: '1' }, id), true, 'the SQL column reads back as 1');

  // The claimed actor must be the owner — no other actor ever gains authority.
  for (const actor of ['peer', 'application', 'automation', 'unknown', '', null]) {
    assert.equal(provenanceAuthorityRowMatches({ ...row, claimed_actor: actor }, id), false, `actor=${actor}`);
  }

  // attested_by must be the LAST hop, and the hop list must be a non-empty list.
  assert.equal(provenanceAuthorityRowMatches({ ...row, attested_by: FORWARDER }, id), false, 'a different attester');
  assert.equal(provenanceAuthorityRowMatches({ ...row, attested_by: null }, id), false);
  assert.equal(provenanceAuthorityRowMatches({ ...row, hops_json: JSON.stringify([FORWARDER, SURFACE]) }, id), true, 'the last hop is the attester');
  assert.equal(provenanceAuthorityRowMatches({ ...row, hops_json: JSON.stringify([SURFACE, FORWARDER]) }, id), false, 'a trailing hop is not the attester');
  for (const hops of ['[]', '', 'not json', null, '"laptop-a"']) {
    assert.equal(provenanceAuthorityRowMatches({ ...row, hops_json: hops }, id), false, `hops_json=${hops}`);
  }

  // The submission IDENTITY is part of the join: session, text hash and submission id must all match.
  assert.equal(provenanceAuthorityRowMatches(row, { ...id, sessionId: 'other' }), false);
  assert.equal(provenanceAuthorityRowMatches(row, { ...id, textSha256: 'b'.repeat(64) }), false);
  assert.equal(provenanceAuthorityRowMatches(row, { ...id, submissionId: 'other' }), false);
  assert.equal(provenanceAuthorityRowMatches(row, { ...id, textSha256: '' }), false, 'no text hash never matches');
  // ...and a non-object is never a row.
  for (const junk of [null, undefined, 42, 'row', [], true]) {
    assert.equal(provenanceAuthorityRowMatches(junk, id), false, String(junk));
  }
});

// ── the production trust root: `pinnedMemberKeyOf()` actually resolves a pinned key ───────────────
//
// Found while building: `pinnedMemberKeyOf()` called `listMachines({})`, and the registry's
// `_rows(deps)` answers `[]` without a db — so the production reader resolved NO key and every
// production chain was refused `unknown_key`, leaving the whole authority path unreachable. The
// unit tests never caught it because they inject `memberKeyOf` directly. This test reads the REAL
// registry row through the REAL process db module.

test('the production trust root resolves the registry row key, so a real chain verifies', () => {
  const db = require('../db');
  const instanceId = 'ctm-trust-root-box';
  db.upsertMachineRow({
    instanceId, displayName: 'trust-root-box', url: 'http://127.0.0.1:1', enabled: 1,
    peer: { memberKey: memberKeyForwarder }, peerSource: 'manifest',
  });

  const reader = sign.pinnedMemberKeyOf();
  assert.equal(reader(instanceId), memberKeyForwarder, 'a bare listMachines({}) resolved no key at all');
  assert.equal(reader('ctm-not-in-the-registry'), '', 'an unknown machine still answers empty, never invents a key');

  // ...and the SAME reader the production verify is handed accepts a chain signed by that machine.
  const targetSessionId = nextSession();
  const submissionId = `sub-${targetSessionId}`;
  const textSha256 = sourceTextSha256(OWNER_TEXT);
  const chain = sign.signOriginStamp(
    stampMod.mintOriginStamp({ auth: OWNER_UI_AUTH, transportKind: 'ws', selfInstanceId: instanceId }),
    { targetSessionId, textSha256, submissionId },
    { dataDir: keyDirForwarder, now: T0 },
  );
  assert.deepEqual(sign.verifyOriginChain(chain, {
    targetSessionId, textSha256, submissionId, memberKeyOf: reader, now: T0, deliveringPeerId: instanceId,
  }), { ok: true }, 'the production trust root must reach the pinned key');
});

// ── the one authority path, end to end ───────────────────────────────────────────────────────────

test('a fully verified owner chain makes the submission ownerDevice and the owner words verify', () => {
  const { sessionId } = seedAuthorityScenario();

  const on = withAuthorityFlag(true, () => evidenceFor(sessionId));
  assert.equal(on.programmaticSubmissions.length, 1);
  assert.equal(on.programmaticSubmissions[0].deviceId, '', 'no device is involved — the chain alone is the authority');
  assert.equal(on.programmaticSubmissions[0].ownerDevice, true, 'a verified owner chain is the owner typing');
  const matched = matchFor(on);
  assert.equal(matched.ok, true, JSON.stringify(matched));
  assert.equal(matched.row.provenance, 'human');

  // ...and with the authority path OFF it is exactly today's behaviour: CTM-typed text is refused.
  const off = withAuthorityFlag(false, () => evidenceFor(sessionId));
  assert.equal(off.programmaticSubmissions[0].ownerDevice, false);
  assert.equal(matchFor(off).reason, 'programmatic_match');
});

test('CTM_AUTH_TEST_WEBAUTHN=1 grants no signed-chain authority either (fail closed)', () => {
  const { sessionId } = seedAuthorityScenario();
  const saved = process.env.CTM_AUTH_TEST_WEBAUTHN;
  process.env.CTM_AUTH_TEST_WEBAUTHN = '1';
  try {
    const evidence = withAuthorityFlag(true, () => evidenceFor(sessionId));
    assert.equal(evidence.programmaticSubmissions[0].ownerDevice, false);
    assert.equal(matchFor(evidence).reason, 'programmatic_match');
  } finally {
    if (saved === undefined) delete process.env.CTM_AUTH_TEST_WEBAUTHN;
    else process.env.CTM_AUTH_TEST_WEBAUTHN = saved;
  }
});

test('a provenance read fault is no authority, and never a throw', () => {
  const { sessionId } = seedAuthorityScenario();
  for (const message of ['database is locked', 'no such table: ctm_prompt_provenance']) {
    const hostile = { prepare() { throw new Error(message); } };
    const evidence = withAuthorityFlag(true, () => evidenceFor(sessionId, hostile));
    assert.equal(evidence.programmaticSubmissions[0].ownerDevice, false, message);
    assert.equal(matchFor(evidence).reason, 'programmatic_match', message);
  }
});

// ── every fallback is EXACTLY today's behaviour ──────────────────────────────────────────────────

test('every non-verified chain falls back to exactly the authority-disabled result', () => {
  // Each case names a distinct fault the receiver can see on the wire; the assertion is the same for
  // all of them — the flag makes no difference, so the entry still refuses the owner's words.
  const cases = [
    {
      name: 'a missing hop (hop list no longer matches the signatures)',
      mutate: (chain) => ({ ...chain, hops: [SURFACE, 'ghost-machine'] }),
      deliverPeer: 'ghost-machine',
    },
    {
      name: 'an unverified chain (bad_sig)',
      mutate: (chain) => ({ ...chain, sigs: [{ ...chain.sigs[0], sig: flipSignature(chain.sigs[0].sig) }] }),
    },
    {
      name: 'an unpinned signer (unknown_key)',
      mutate: (chain) => chain,
      overrides: { memberKeyOf: () => '' },
    },
    {
      name: 'a replayed nonce (replay)',
      mutate: (chain) => chain,
      overrides: { nonceSeen: () => true },
    },
    {
      name: 'a signature outside the window (stale)',
      mutate: (chain) => chain,
      overrides: { now: T0 + 400_000 },
    },
    {
      name: 'the stamp moved to another session (binding)',
      mutate: (chain) => chain,
      overrides: { targetSessionId: 'sess-somewhere-else' },
    },
    {
      name: 'the stamp bound to another text hash (binding)',
      mutate: (chain) => chain,
      overrides: { textSha256: sourceTextSha256('a different prompt') },
    },
    {
      name: 'a missing delivering peer (chain)',
      mutate: (chain) => chain,
      overrides: { deliveringPeerId: null },
      deliverPeer: null,
    },
    {
      name: 'an attested_by that is not the last hop (chain)',
      mutate: (chain) => chain,
      overrides: { deliveringPeerId: FORWARDER },
      deliverPeer: FORWARDER,
    },
    {
      // a fully signed chain whose origin is a PINNED but UNTRUSTED machine.
      // The chain is cryptographically perfect; the trust boundary is the only thing refusing it.
      name: 'an untrusted origin (untrusted)',
      mutate: (chain) => chain,
      overrides: { trustedHop: (hop) => hop !== SURFACE },
    },
    {
      name: 'a THROWING trust predicate (untrusted, fail closed)',
      mutate: (chain) => chain,
      overrides: { trustedHop: () => { throw new Error('trust store unreadable'); } },
    },
  ];

  for (const entry of cases) {
    const sessionId = nextSession();
    const submissionId = `sub-${sessionId}`;
    const textSha256 = sourceTextSha256(OWNER_TEXT);
    const chain = entry.mutate(chainFor({ targetSessionId: sessionId, textSha256, submissionId }));
    const verdict = verify(chain, { targetSessionId: sessionId, textSha256, submissionId, ...entry.overrides });
    assert.equal(verdict.ok, false, `${entry.name}: the chain must be refused`);
    assert.equal(typeof verdict.code, 'string', `${entry.name}: a refusal carries its code`);
    seedSubmission({
      sessionId, submissionId, chain, verdict,
      deliverPeer: entry.deliverPeer === undefined ? SURFACE : entry.deliverPeer,
    });

    const on = withAuthorityFlag(true, () => evidenceFor(sessionId));
    const off = withAuthorityFlag(false, () => evidenceFor(sessionId));
    assert.deepEqual(on.programmaticSubmissions, off.programmaticSubmissions, `${entry.name}: identical to today`);
    assert.equal(on.programmaticSubmissions[0].ownerDevice, false, entry.name);
    assert.equal(matchFor(on).reason, 'programmatic_match', entry.name);
  }
});

// ── a non-owner claimed actor with a verified chain never gains authority ────────────────────────

test('a claimed actor other than owner never gains authority, however the row got there', () => {
  for (const actor of ['peer', 'application', 'automation']) {
    const { sessionId, submissionId } = seedAuthorityScenario();
    // The chain verified — only the recorded claimed actor differs (what a forged/foreign row would look like).
    provenanceDb.prepare('UPDATE ctm_prompt_provenance SET claimed_actor = ? WHERE ctm_session_id = ? AND submission_id = ?')
      .run(actor, sessionId, submissionId);
    const evidence = withAuthorityFlag(true, () => evidenceFor(sessionId));
    assert.equal(evidence.programmaticSubmissions[0].ownerDevice, false, actor);
    assert.equal(matchFor(evidence).reason, 'programmatic_match', actor);
  }

  // ...and a chain whose actor is not the owner is refused by the stamp codec before it is even a row:
  // the owner door mints only `owner`, so the recorded row carries no owner claim and no authority.
  const sessionId = nextSession();
  const submissionId = `sub-${sessionId}`;
  const textSha256 = sourceTextSha256(OWNER_TEXT);
  const forged = {
    ...chainFor({ targetSessionId: sessionId, textSha256, submissionId }),
    actor: 'application', source: 'program_lane',
  };
  seedSubmission({
    sessionId, submissionId, chain: forged,
    verdict: verify(forged, { targetSessionId: sessionId, textSha256, submissionId }),
  });
  const row = provenanceDb.prepare('SELECT claimed_actor, chain_verified FROM ctm_prompt_provenance WHERE ctm_session_id = ?')
    .get(sessionId);
  assert.equal(row.claimed_actor, null, 'a non-owner stamp is not honoured — there is no claimed owner');
  assert.equal(withAuthorityFlag(true, () => evidenceFor(sessionId)).programmaticSubmissions[0].ownerDevice, false);
});
