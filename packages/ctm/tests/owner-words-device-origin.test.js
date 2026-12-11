// @test-inputs: ../lib/owner-evidence-rows.js ../lib/program/grants.js ../lib/program/owner-questions.js ../lib/program/transcript-recent.js ../lib/remote-relay-store.js ../lib/conversation-store-v2.js ../lib/mobile-auth-device-tokens.js ../lib/storage/program-store.js ../lib/api/programs/
'use strict';

// (the owner's PHONE-typed words must verify; CTM-typed text must still be refused). The
// scenario: the owner typed a reply ON THEIR PAIRED iPHONE, the v2 store holds it as a human
// `user_prompt`, and the phone reply was delivered through `ctm_remote_submissions` with a real
// `device_id` — so condition (3) of `matchOwnerWordsRow` refused the owner with `programmatic_match`.
// The fix: a ledger entry CTM delivered for a claimed, passkey-bound, unrevoked device is the OWNER
// typing, and the echo rule must read `created_at` (a NUMBER), not `updated_at`.
//
// Tier: unit. In-memory better-sqlite3 with the real ensure* DDL, an injected evidence reader and a
// fake clock — no port, no timer, no real transcript. The clock, the ids and every quoted string are
// synthetic.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Readable } = require('node:stream');
const Database = require('better-sqlite3');

const { collectOwnerEvidence } = require('../lib/owner-evidence-rows');
const grantsModule = require('../lib/program/grants');
const { createOwnerQuestions } = require('../lib/program/owner-questions');
const { createProgramStore } = require('../lib/storage/program-store');
const { ensureConversationStoreV2 } = require('../lib/conversation-store-v2');
const { ensureRemoteRelaySchema } = require('../lib/remote-relay-store');
const { ensureMobileAuthSchema } = require('../lib/mobile-auth-device-tokens');
const programsApi = require('../lib/api/programs');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const EM = 'sess-em-phone';
const TL = 'sess-tl-lane';
const T0 = 1_700_000_000_000;
// The phone reply CTM delivered — synthetic owner words, so it reads as a fixture and never as the
// owner's real reply.
const OWNER_TEXT = 'synthetic: please continue with the fixes and restart the boxes';
const QUOTE = OWNER_TEXT;
const DEV = 'dev_fixture_iphone';
const URL_A = 'git@github.com:example-owner/alpha.git';
const URL_B = 'git@github.com:example-owner/beta.git';
const REF = 'refs/heads/main';
const SHA = 'a'.repeat(40);

// --- fixtures -------------------------------------------------------------------------------------

function fixtureDb({ devices = true } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  ensureConversationStoreV2(db);
  ensureRemoteRelaySchema(db);
  if (devices) ensureMobileAuthSchema(db);
  return db;
}

function transcriptRow(db, { key, kind, text, provenance, position, atMs }) {
  db.prepare(`INSERT INTO conversation_text_items_v2
      (stable_key, session_id, turn_id, kind, text, content_hash, provenance, provider, model,
       source_event_digest, provider_message_digest, created_at_ms)
      VALUES (?, ?, 'turn_1', ?, ?, ?, ?, 'claude', NULL, '', '', ?)`)
    .run(key, EM, kind, text, Buffer.alloc(32), provenance, atMs);
  db.prepare('INSERT INTO conversation_item_placement_v2 (session_id, stable_key, position_key, visible) VALUES (?, ?, ?, 1)')
    .run(EM, key, position);
}

/** One ledger entry: the phone reply CTM delivered on the owner's behalf. */
function submission(db, { id, text = QUOTE, deviceId = DEV, createdAt = T0, updatedAt = T0, type = 'session.send_message' }) {
  db.prepare(`INSERT INTO ctm_remote_submissions
      (message_id, session_id, device_id, message_type, text_hash, text_preview, status, result_json, attempts, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'accepted_by_terminal', '{"source":"remote-api"}', 1, ?, ?)`)
    .run(`remote-v2:${id}`, EM, deviceId, type, grantsModule.submissionTextHash(text), text.slice(0, 240), createdAt, updatedAt);
  db.prepare('INSERT INTO ctm_remote_submission_text (message_id, text, created_at) VALUES (?, ?, ?)')
    .run(`remote-v2:${id}`, text, createdAt);
}

/** One ctm_device_tokens row: a phone with a claim + passkey binding, unrevoked unless said otherwise. */
function device(db, { id = DEV, claimedAt = T0 - 86_400_000, passkeyAt = T0 - 86_400_000, revokedAt = null, expiresAt = null } = {}) {
  db.prepare(`INSERT INTO ctm_device_tokens
      (id, label, token_hash, scopes, webauthn_required, created_at, claimed_at, passkey_bound_at, revoked_at, expires_at)
      VALUES (?, 'iPhone Safari', ?, '[]', 1, ?, ?, ?, ?, ?)`)
    .run(id, `hash_${id}`, T0 - 86_400_000, claimedAt, passkeyAt, revokedAt, expiresAt);
}

function evidenceOf(db, options = {}) {
  return collectOwnerEvidence({ transcriptDb: db, ledgerDb: db, programDb: null }, { sessionId: EM, sinceMs: 0, nowMs: T0 + 1000, ...options });
}

function match(evidence) {
  return grantsModule.matchOwnerWordsRow({
    transcriptRows: evidence.transcriptRows,
    programmaticSubmissions: evidence.programmaticSubmissions,
    quoteNorm: grantsModule.normalizeQuoteText(QUOTE),
  });
}

// --- The owner's phone reply IS the owner ---------------------------------------------

test('a compacted session whose phone reply rode the ledger still verifies (repro of the scenario)', async () => {
  const db = fixtureDb();
  // The transcript, in order: older human rows, the /compact local_command context note, the compaction
  // summary, task-notification rows, then the owner's own human row at T0.
  transcriptRow(db, { key: 'k1', kind: 'user_prompt', text: 'start here', provenance: 'human', position: '0001', atMs: T0 - 5000 });
  transcriptRow(db, { key: 'k2', kind: 'context_note', text: '[/compact]', provenance: 'local_command', position: '0002', atMs: T0 - 4000 });
  transcriptRow(db, { key: 'k3', kind: 'context_note', text: 'Compaction summary of earlier turns', provenance: 'compaction', position: '0003', atMs: T0 - 3000 });
  transcriptRow(db, { key: 'k4', kind: 'context_note', text: '[task notification] lane finished', provenance: 'task_notification', position: '0004', atMs: T0 - 2000 });
  transcriptRow(db, { key: 'k5', kind: 'user_prompt', text: OWNER_TEXT, provenance: 'human', position: '0005', atMs: T0 });
  // The phone reply, delivered by CTM through the ledger with the OWNER'S device id, at the row's instant.
  device(db);
  submission(db, { id: 'aaa1', createdAt: T0, updatedAt: T0 });

  const evidence = evidenceOf(db);
  assert.equal(evidence.programmaticSubmissions.length, 1);
  assert.equal(evidence.programmaticSubmissions[0].deviceId, DEV);
  assert.equal(evidence.programmaticSubmissions[0].ownerDevice, true, 'a claimed + passkey-bound device is the owner');
  assert.equal(evidence.programmaticSubmissions[0].at, T0, 'at is created_at in ms, never updated_at');

  const matched = match(evidence);
  assert.equal(matched.ok, true, JSON.stringify(matched));
  assert.equal(matched.row.provenance, 'human');
  assert.equal(matched.row.row_ref, 'k5');

  // ...and the same evidence closes the owner's question end to end.
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const questions = createOwnerQuestions({
    store: (op, args) => store.mutate(op, args),
    db: () => db,
    nowMs: () => T0,
    ownerEvidence: async () => evidenceOf(db),
  });
  // The store refuses an open with no `ask` (`ask_required`) and none with no `how_to_answer`
  // (`invalid_request`, 1..300) — the second sentence is the file's own question re-stated as the answer.
  const opened = await questions.open({ ask: 'Should I continue with the fixes and restart the boxes when needed?', askerSessionId: EM, question: 'Should I continue with the fixes and restart the boxes when needed?', howToAnswer: 'Reply with "go" or "stop".' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const closed = await questions.close({ callerSessionId: EM, id: opened.question.id, state: 'answered', ownerWords: QUOTE });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(closed.question.state, 'answered');
});

// --- Every other ledger entry is CTM typing ----------------------------------------------

test('a non-owner-device entry still refuses — every device shape, plus the mixed case', async () => {
  const cases = [
    ['program event pe-1 (empty device_id)', { deviceId: '' }],
    ['loopback', { deviceId: 'loopback' }],
    ['env token', { deviceId: 'env-abc' }],
    ['sync peer', { deviceId: 'sync-peer-x' }],
    ['unknown device id', { deviceId: 'dev_not_in_table' }],
    ['revoked device', { deviceId: 'dev_revoked', seed: { id: 'dev_revoked', revokedAt: T0 - 1000 } }],
    ['unclaimed device', { deviceId: 'dev_unclaimed', seed: { id: 'dev_unclaimed', claimedAt: null } }],
    ['no passkey binding', { deviceId: 'dev_nopasskey', seed: { id: 'dev_nopasskey', passkeyAt: null } }],
    ['expired device', { deviceId: 'dev_expired', seed: { id: 'dev_expired', expiresAt: T0 - 1000 } }],
  ];
  for (const [name, cfg] of cases) {
    const db = fixtureDb();
    transcriptRow(db, { key: 'k1', kind: 'user_prompt', text: OWNER_TEXT, provenance: 'human', position: '0001', atMs: T0 });
    if (cfg.seed) device(db, cfg.seed);
    submission(db, { id: name, deviceId: cfg.deviceId, createdAt: T0 - 1000 });
    const evidence = evidenceOf(db);
    assert.equal(evidence.programmaticSubmissions[0].ownerDevice, false, name);
    assert.equal(match(evidence).reason, 'programmatic_match', `${name}: CTM-typed text never passes as the owner's`);
  }

  // The MIXED case: the owner's own device entry AND a pe- event carrying the same text within 120 s.
  const mixed = fixtureDb();
  transcriptRow(mixed, { key: 'k1', kind: 'user_prompt', text: OWNER_TEXT, provenance: 'human', position: '0001', atMs: T0 });
  device(mixed);
  submission(mixed, { id: 'phone', deviceId: DEV, createdAt: T0, updatedAt: T0 });
  submission(mixed, { id: 'event', deviceId: '', createdAt: T0 + 30_000, updatedAt: T0 + 30_000 });
  const mixedEvidence = evidenceOf(mixed);
  assert.equal(mixedEvidence.programmaticSubmissions.filter((e) => e.ownerDevice).length, 1, 'exactly the phone entry');
  assert.equal(mixedEvidence.programmaticSubmissions.filter((e) => !e.ownerDevice).length, 1, 'exactly the pe- entry');
  assert.equal(match(mixedEvidence).reason, 'programmatic_match', 'one pe- entry carrying the text still refuses');

  // A missing ctm_device_tokens table fails CLOSED — the phone reply cannot be proven, so it refuses.
  const bare = fixtureDb({ devices: false });
  transcriptRow(bare, { key: 'k1', kind: 'user_prompt', text: OWNER_TEXT, provenance: 'human', position: '0001', atMs: T0 });
  submission(bare, { id: 'bbb1', createdAt: T0 - 1000 });
  assert.equal(evidenceOf(bare).programmaticSubmissions[0].ownerDevice, false);
  assert.equal(match(evidenceOf(bare)).reason, 'programmatic_match');

  // A row that is not the owner's own is not_human, with no ledger entry at all.
  for (const provenance of ['peer', 'task_notification']) {
    const w = fixtureDb();
    transcriptRow(w, { key: 'k1', kind: 'context_note', text: OWNER_TEXT, provenance, position: '0001', atMs: T0 });
    assert.equal(match(evidenceOf(w)).reason, 'not_human', provenance);
  }

  // The ledger fault contract is UNCHANGED: a non-"no such table" read error still propagates.
  const hostile = { prepare() { throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }); } };
  assert.throws(() => collectOwnerEvidence({ transcriptDb: null, ledgerDb: hostile, programDb: null }, { sessionId: EM, sinceMs: 0 }),
    /database is locked/);
});

// --- The echo rule's clock is created_at, read as a number -------------------------------------

test('while CTM_AUTH_TEST_WEBAUTHN is on, no device is the owner (a test-minted passkey must not count)', () => {
  const saved = process.env.CTM_AUTH_TEST_WEBAUTHN;
  try {
    process.env.CTM_AUTH_TEST_WEBAUTHN = '1';
    const db = fixtureDb();
    transcriptRow(db, { key: 'f1', kind: 'user_prompt', text: OWNER_TEXT, provenance: 'human', position: '0001', atMs: T0 });
    device(db);
    submission(db, { id: 'fff1', createdAt: T0, updatedAt: T0 });
    const evidence = evidenceOf(db);
    assert.equal(evidence.programmaticSubmissions[0].ownerDevice, false);
    assert.equal(match(evidence).reason, 'programmatic_match');
  } finally {
    if (saved === undefined) delete process.env.CTM_AUTH_TEST_WEBAUTHN; else process.env.CTM_AUTH_TEST_WEBAUTHN = saved;
  }
});

test('created_at (ms) is the anchor — a later echo never refuses, an earlier injection does', () => {
  const rowAt = T0;
  const carried = `ok, ${QUOTE}`;
  const human = { text: carried, at: new Date(rowAt).toISOString(), provenance: 'human', row_ref: 'r' };
  const attest = (entry) => grantsModule.matchOwnerWordsRow({
    transcriptRows: [human], programmaticSubmissions: [entry],
    quoteNorm: grantsModule.normalizeQuoteText(carried),
  });

  // 10 min AFTER the row: an echo, never the source — ok.
  assert.equal(attest({ text: carried, at: rowAt + 600_000 }).ok, true, 'a numeric ms 10 min later is an echo');
  // created_at before the row but updated_at 10 min after: still an injection (the anchor is created_at).
  assert.equal(attest({ text: carried, at: rowAt - 300_000 }).reason, 'programmatic_match');
  // No usable value stays conservative.
  assert.equal(attest({ text: carried }).reason, 'programmatic_match');
  assert.equal(attest({ text: carried, at: 'not a time' }).reason, 'programmatic_match');

  // The same two, pinned through mapSubmissionRows (created_at is what the reader emits).
  const db = fixtureDb();
  device(db);
  submission(db, { id: 'echo', createdAt: rowAt + 600_000, updatedAt: rowAt + 900_000 });
  const echo = collectOwnerEvidence({ transcriptDb: db, ledgerDb: db, programDb: null }, { sessionId: EM, sinceMs: 0, nowMs: T0 + 1000 });
  assert.equal(echo.programmaticSubmissions[0].at, rowAt + 600_000, 'at follows created_at, not the later updated_at');
  assert.equal(grantsModule.matchOwnerWordsRow({
    transcriptRows: [{ text: QUOTE, at: rowAt, provenance: 'human' }],
    programmaticSubmissions: echo.programmaticSubmissions,
    quoteNorm: grantsModule.normalizeQuoteText(QUOTE),
  }).ok, true);
});

// --- The close says WHY ------------------------------------------------------------------------

test('a refused answered close carries the reason beside owner_words_unverified', async () => {
  const at = new Date(T0).toISOString();
  const build = (evidence) => {
    const db = fixtureDb();
    const store = createProgramStore({ getCoreDb: () => db });
    store.ensureOnce(db);
    return {
      db,
      questions: createOwnerQuestions({
        store: (op, args) => store.mutate(op, args), db: () => db, nowMs: () => T0,
        ...(evidence === undefined ? {} : { ownerEvidence: evidence }),
      }),
    };
  };
  const closeWith = async (questions, ownerWords = QUOTE) => {
    const opened = await questions.open({ ask: 'Do you want me to keep going?', askerSessionId: EM, question: 'Do you want me to keep going?', howToAnswer: 'Reply "yes" or "no".' });
    return questions.close({ callerSessionId: EM, id: opened.question.id, state: 'answered', ownerWords });
  };

  // No reader at all.
  assert.deepEqual(await closeWith(build(undefined).questions), { ok: false, code: 'owner_words_unverified', reason: 'reader_missing', field: 'owner_words', rule: 'no owner-evidence reader is configured for this session' });
  // A reader that throws.
  const previousError = console.error;
  console.error = () => {};
  try {
    const w = build(() => { throw new Error('store down'); });
    assert.deepEqual(await closeWith(w.questions), { ok: false, code: 'owner_words_unverified', reason: 'evidence_unavailable', field: 'owner_words', rule: 'the owner-evidence source could not be read' });
  } finally {
    console.error = previousError;
  }
  // A quote no row carries.
  // This reader supplies no freshness, so the close names the miss
  // `quote_not_in_transcript` (was the bare 'quote_not_found').
  assert.equal((await closeWith(build(async () => ({ transcriptRows: [], programmaticSubmissions: [] })).questions)).reason, 'quote_not_in_transcript');
  // A row that is not the owner's.
  assert.equal((await closeWith(build(async () => ({
    transcriptRows: [{ text: QUOTE, at, provenance: 'peer' }], programmaticSubmissions: [],
  })).questions)).reason, 'not_human');
  // The owner's row is carried by CTM's own ledger.
  assert.equal((await closeWith(build(async () => ({
    transcriptRows: [{ text: QUOTE, at, provenance: 'human' }], programmaticSubmissions: [{ text: QUOTE, at: T0 }],
  })).questions)).reason, 'programmatic_match');
});

// --- An owner-device submission is a POSITIVE rule-(1) carrier --------------------------
//
// The scenario: the owner replied "synthetic: yes, proceed" from their phone. CTM recorded the submission in
// `ctm_remote_submissions` shortly BEFORE the provider transcript admitted the row (much later), so rule
// (1) found no transcript row and answered `quote_not_found` even though the ledger entry was already
// `ownerDevice:true`. That entry satisfies rule (1) itself now.

const APPROVED = 'synthetic: yes, proceed';

test('no transcript row, an ownerDevice submission carrying the quote returns the owner_device row', () => {
  const at = new Date(T0).toISOString();
  const matched = grantsModule.matchOwnerWordsRow({
    transcriptRows: [],
    programmaticSubmissions: [{ text: APPROVED, at, ownerDevice: true, id: 'remote-v2:x' }],
    quoteNorm: grantsModule.normalizeQuoteText(APPROVED),
  });
  assert.equal(matched.ok, true, JSON.stringify(matched));
  assert.equal(matched.reason, 'ok');
  assert.equal(matched.row.provenance, 'owner_device');
  assert.equal(matched.row.row_ref, 'submission:remote-v2:x');
  assert.equal(matched.row.text, APPROVED);
  assert.equal(matched.row.at, at);
});

test('a ledger at in ms (the production reader shape) comes back as ISO, so grants.js Date.parse reads it', () => {
  const matched = grantsModule.matchOwnerWordsRow({
    transcriptRows: [],
    programmaticSubmissions: [{ text: APPROVED, at: T0, ownerDevice: true, id: 'remote-v2:x' }],
    quoteNorm: grantsModule.normalizeQuoteText(APPROVED),
  });
  assert.equal(matched.ok, true, JSON.stringify(matched));
  assert.equal(matched.row.at, new Date(T0).toISOString());
  assert.equal(Date.parse(matched.row.at), T0);
});

test('the same submission with ownerDevice:false is quote_not_found — CTM-typed text never attests', () => {
  const matched = grantsModule.matchOwnerWordsRow({
    transcriptRows: [],
    programmaticSubmissions: [{ text: APPROVED, at: T0, ownerDevice: false, id: 'remote-v2:y' }],
    quoteNorm: grantsModule.normalizeQuoteText(APPROVED),
  });
  assert.deepEqual(matched, { ok: false, reason: 'quote_not_found', row: null });
});

test('an ownerDevice submission whose text does not carry the quote is quote_not_found', () => {
  const matched = grantsModule.matchOwnerWordsRow({
    transcriptRows: [],
    programmaticSubmissions: [{ text: 'something else entirely', at: T0, ownerDevice: true, id: 'remote-v2:z' }],
    quoteNorm: grantsModule.normalizeQuoteText(APPROVED),
  });
  assert.deepEqual(matched, { ok: false, reason: 'quote_not_found', row: null });
});

test('the owner-device carrier reads the SAME `submissionCarriesQuote` shapes (preview, hash, malformed)', () => {
  const quoteNorm = grantsModule.normalizeQuoteText(APPROVED);
  const attests = (entry) => grantsModule.matchOwnerWordsRow({ transcriptRows: [], programmaticSubmissions: [entry], quoteNorm });
  // The 240-char preview carries it (a text row already pruned).
  assert.equal(attests({ preview: `ok, ${APPROVED}`, at: T0, ownerDevice: true, id: 'p' }).row.row_ref, 'submission:p');
  // The 32-hex hash carries it (both text rows pruned).
  assert.equal(attests({ textHash: grantsModule.submissionTextHash(APPROVED), at: T0, ownerDevice: true, id: 'h' }).ok, true);
  // No id at all: still attests, with a null row_ref (the row is unnamed, never a wrong name).
  const noId = attests({ text: APPROVED, at: T0, ownerDevice: true });
  assert.equal(noId.ok, true);
  assert.equal(noId.row.row_ref, null);
  // Malformed / non-object entries never throw and never attest.
  assert.equal(grantsModule.matchOwnerWordsRow({ transcriptRows: [], programmaticSubmissions: [null, undefined, 'nope', 42], quoteNorm }).reason, 'quote_not_found');
  // An ownerDevice entry can never satisfy an EMPTY quote (the matcher's own early return).
  assert.equal(grantsModule.matchOwnerWordsRow({ transcriptRows: [], programmaticSubmissions: [{ text: APPROVED, ownerDevice: true }], quoteNorm: '   ' }).reason, 'quote_not_found');
});

test('the fallback only fires when NO transcript row carries the quote — rules (2)/(3) are untouched', () => {
  const quoteNorm = grantsModule.normalizeQuoteText(APPROVED);
  // A carrying row that is not human still answers not_human, even beside an owner-device entry.
  assert.equal(grantsModule.matchOwnerWordsRow({
    transcriptRows: [{ text: APPROVED, at: T0, provenance: 'peer' }],
    programmaticSubmissions: [{ text: APPROVED, at: T0, ownerDevice: true, id: 'remote-v2:x' }],
    quoteNorm,
  }).reason, 'not_human');
  // A human row wins outright — the owner-device fallback is only reached on an EMPTY matching set.
  const humanFirst = grantsModule.matchOwnerWordsRow({
    transcriptRows: [{ text: APPROVED, at: T0, provenance: 'human', row_ref: 'r1' }],
    programmaticSubmissions: [{ text: APPROVED, at: T0, ownerDevice: true, id: 'remote-v2:x' }],
    quoteNorm,
  });
  assert.equal(humanFirst.ok, true);
  assert.equal(humanFirst.row.provenance, 'human');
  assert.equal(humanFirst.row.row_ref, 'r1');
});

test('through the real reader: a lagging transcript + an owner-device ledger row attests', () => {
  // The scenario's exact shape: the ledger holds the phone reply BEFORE the transcript admits the row.
  const db = fixtureDb();
  device(db);
  submission(db, { id: 'late', text: APPROVED, deviceId: DEV, createdAt: T0 });
  const evidence = evidenceOf(db);
  assert.equal(evidence.transcriptRows.length, 0, 'the transcript has not admitted the row yet');
  assert.equal(evidence.programmaticSubmissions[0].ownerDevice, true);
  assert.equal(evidence.programmaticSubmissions[0].id, 'remote-v2:late', 'mapSubmissionRows carries the ledger id through');
  const matched = grantsModule.matchOwnerWordsRow({
    transcriptRows: evidence.transcriptRows,
    programmaticSubmissions: evidence.programmaticSubmissions,
    quoteNorm: grantsModule.normalizeQuoteText(APPROVED),
  });
  assert.equal(matched.ok, true, JSON.stringify(matched));
  assert.equal(matched.row.provenance, 'owner_device');
  assert.equal(matched.row.row_ref, 'submission:remote-v2:late');

  // The SAME ledger row from a NON-owner device (a program event) does not attest: quote_not_found.
  const bare = fixtureDb();
  submission(bare, { id: 'pe', text: APPROVED, deviceId: '', createdAt: T0 });
  const ev2 = evidenceOf(bare);
  assert.equal(ev2.programmaticSubmissions[0].ownerDevice, false);
  assert.equal(grantsModule.matchOwnerWordsRow({
    transcriptRows: ev2.transcriptRows, programmaticSubmissions: ev2.programmaticSubmissions, quoteNorm: grantsModule.normalizeQuoteText(APPROVED),
  }).reason, 'quote_not_found');
});

// --- The repeat request, and the EM is never a grantee -------------------------

function programWorld({ ownerEvidence } = {}) {
  const db = fixtureDb();
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog', title: 'Program', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}',
    createdAt: '2026-11-05T00:00:00.000Z',
  }).id;
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'lane', title: 'Lane', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: TL,
    createdAt: '2026-11-05T00:00:00.000Z',
  }).ticket_id;
  mutate('programMemberUpsert', { ctmSessionId: TL, programId, role: 'tl', ticketId, joinedAt: '2026-11-05T00:00:00.000Z' });
  mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: '2026-11-05T00:00:00.000Z' });
  const clock = { t: T0 };
  const grants = grantsModule.createGrants({ store: mutate, db, now: () => clock.t, ...(ownerEvidence ? { ownerEvidence } : {}) });
  return { db, store, mutate, grants, clock, programId, ticketId, rows: () => db.prepare('SELECT * FROM program_grants ORDER BY rowid ASC').all() };
}

function standingEvidence(readyTargets, text = 'synthetic: push both remotes going forward') {
  return async () => ({
    transcriptRows: [{ text, at: new Date(T0 - 60_000).toISOString(), provenance: 'human', row_ref: 'r' }],
    programmaticSubmissions: [],
    readyTargets,
  });
}

test('the standing asymmetry — a READY report binds remote A, remote B stays target_not_named', async () => {
  const ready = [{ report_id: 1, lane_session_id: TL, remote_url: URL_A, ref: REF, sha: SHA, created_at: new Date(T0 - 120_000).toISOString() }];
  const w = programWorld({ ownerEvidence: standingEvidence(ready) });
  const standing = (remote) => w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, action: 'git_push', standing: true,
    target: { remote_url: remote, ref: REF }, quote: 'synthetic: push both remotes going forward',
  });
  const a = await standing(URL_A);
  assert.equal(a.state, 'active', JSON.stringify(a));
  assert.equal(a.attestation.bound, 'standing');
  const b = await standing(URL_B);
  assert.equal(b.state, 'pending');
  assert.equal(b.reason, 'target_not_named', 'no READY report names remote B');

  // The phrase rule, on a target with no active row (a repeat of A would report already_active).
  const fresh = programWorld({ ownerEvidence: standingEvidence(ready, 'push both when ready, just do it') });
  const noPhrase = await fresh.grants.requestGrant({
    programId: fresh.programId, emSessionId: EM, action: 'git_push', standing: true,
    target: { remote_url: URL_A, ref: REF }, quote: 'push both when ready, just do it',
  });
  assert.equal(noPhrase.state, 'pending');
  assert.equal(noPhrase.reason, 'standing_phrase_missing');
});

test('a repeat request for an already-active grant reports it and creates nothing', async () => {
  const ready = [{ report_id: 1, lane_session_id: TL, remote_url: URL_B, ref: REF, sha: SHA, created_at: new Date(T0 - 120_000).toISOString() }];
  const w = programWorld({ ownerEvidence: standingEvidence(ready) });
  const request = () => w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, action: 'git_push', standing: true,
    target: { remote_url: URL_B, ref: REF }, quote: 'synthetic: push both remotes going forward',
  });
  const first = await request();
  assert.equal(first.state, 'active', JSON.stringify(first));
  const before = w.rows().length;
  const again = await request();
  assert.equal(again.state, 'active');
  assert.equal(again.reason, 'already_active');
  assert.equal(again.id, first.id, 'the SAME row, not a duplicate');
  assert.equal(w.rows().length, before, 'no new row was created');

  // An expired row does not count.
  w.db.prepare('UPDATE program_grants SET expires_at = ? WHERE id = ?').run(new Date(T0 - 1000).toISOString(), first.id);
  const afterExpiry = await request();
  assert.notEqual(afterExpiry.reason, 'already_active', 'an expired grant is not reported as active');

  // ...and neither does a used-up one.
  const w2 = programWorld({ ownerEvidence: standingEvidence(ready) });
  const second = await w2.grants.requestGrant({
    programId: w2.programId, emSessionId: EM, action: 'git_push', standing: true,
    target: { remote_url: URL_B, ref: REF }, quote: 'synthetic: push both remotes going forward',
  });
  w2.db.prepare('UPDATE program_grants SET consumed_uses = max_uses WHERE id = ?').run(second.id);
  const usedUp = await w2.grants.requestGrant({
    programId: w2.programId, emSessionId: EM, action: 'git_push', standing: true,
    target: { remote_url: URL_B, ref: REF }, quote: 'synthetic: push both remotes going forward',
  });
  assert.notEqual(usedUp.reason, 'already_active', 'a used-up grant is not reported as active');
});

test('the EM is never a grantee — grantee_not_lane with reason em_not_grantee', async () => {
  const w = programWorld();
  const error = await w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, granteeSessionId: EM, action: 'git_push',
    target: { remote_url: URL_A, ref: REF, sha: SHA }, quote: 'push it',
  }).then(() => null, (err) => err);
  assert.equal(error.code, 'grantee_not_lane');
  assert.equal(error.reason, 'em_not_grantee');
  assert.equal(error.hint, grantsModule.EM_NOT_GRANTEE_HINT);
  assert.match(error.hint, /EM never holds a grant/);

  // ...and the door carries both through to the caller.
  programsApi.configure({ dbModule: { db: w.db, dbFor: () => w.db, getDomainDb: () => w.db, programStoreMutate: (op, args) => w.store.mutate(op, args), getSetting: (_k, d) => d, setSetting: () => {}, flushWal: () => {} }, grants: w.grants });
  const req = Readable.from([Buffer.from(JSON.stringify({ ctm_session_id: EM, grantee_session_id: EM, action: 'git_push', target: { remote_url: URL_A, ref: REF, sha: SHA } }))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json', authorization: 'Bearer door-token' };
  const res = { status: 0, body: '', writeHead(s) { this.status = s; }, end(b) { this.body = String(b || ''); } };
  const previous = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = 'door-token';
  try {
    await programsApi._handlers().handlePostGrantRequest(req, res, w.programId);
  } finally {
    if (previous === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = previous;
  }
  assert.equal(res.status, 400, res.body);
  const body = JSON.parse(res.body);
  assert.equal(body.code, 'grantee_not_lane');
  assert.equal(body.reason, 'em_not_grantee');
  assert.equal(body.hint, grantsModule.EM_NOT_GRANTEE_HINT);
});
