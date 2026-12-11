'use strict';

// @test-inputs: ../lib/program/implicit-go.js ../lib/program/grants.js ../lib/program/owner-words-reasons.js ../lib/program/owner-words-match.js ../lib/program/ref-canonical.js ../lib/env-flags.js ../lib/program/transcript-recent.js ../lib/storage/program-store.js

// The IMPLICIT-GO truth
// table — one case per condition, each failing ALONE — plus the abuse meta-test: a peer-relayed go
// never binds and ambiguity fails closed. The rule: a plain owner go word binds ONE pending git_push
// grant only when exactly one READY push target exists, the EM restated it in the message right before
// the go, exactly one push is pending, and the target is not a force push.
//
// TIER: unit. Every input is hand-written — no store, no server, no child process. `implicitGoBinding` is
// driven directly (its pure contract), and `attestOwnerWords` is driven to prove the branch sits AFTER
// the existing rules (relay / programmatic echo still win) and is threaded from the caller's inputs.

const assert = require('node:assert/strict');
const test = require('node:test');

const grants = require('../lib/program/grants');
const ig = require('../lib/program/implicit-go');
const reasons = require('../lib/program/owner-words-reasons');

// The motivating shape: a decided row restated an 8-char abbreviation instead of the full sha.
const SHA = `abc4880a${'0'.repeat(32)}`; // a full 40-hex sha whose 8-char prefix is abc4880a
const SHA7 = SHA.slice(0, 8); // "abc4880a"
const REMOTE = 'git@github.com:example-owner/tools.git';
const REF = 'refs/heads/main';
const TARGET = Object.freeze({ remote_url: REMOTE, ref: REF, sha: SHA });
const ROW_AT = '2020-01-02T07:49:00.000Z'; // the owner's typed go row
const READY_AT = '2020-01-02T07:48:00.000Z'; // the READY report / EM restatement, before the go
const EM_AT = '2020-01-02T07:48:30.000Z'; // the EM's assistant row, before the go
const READY_ENTRY = Object.freeze({
  report_id: 9, lane_session_id: 'tl-1', remote_url: REMOTE, ref: REF, sha: SHA, created_at: READY_AT,
});
const EM_ROW = Object.freeze({ kind: 'assistant_final', text: `pushed ${SHA7}`, createdAtMs: Date.parse(EM_AT) });
const GRANT_ID = 'g_implicit_1';
const GO_QUOTE = 'but approved';

/** The all-green input; one override per condition turns exactly that condition false. */
function baseInput(overrides = {}) {
  return {
    action: 'git_push',
    target: TARGET,
    quoteNorm: GO_QUOTE,
    ownerAtMs: Date.parse(ROW_AT),
    previousOwnerAtMs: null,
    readyTargets: [READY_ENTRY],
    emAssistantRows: [EM_ROW],
    pendingPushGrantIds: [GRANT_ID],
    grantId: GRANT_ID,
    ...overrides,
  };
}

/** attestOwnerWords' input: a human go row plus the threaded implicit-go inputs. */
function attestInput(transcriptRows, implicitGo, overrides = {}) {
  return {
    action: 'git_push',
    target: TARGET,
    quote: GO_QUOTE,
    transcriptRows,
    implicitGo: {
      readyTargets: [READY_ENTRY],
      previousOwnerAtMs: null,
      emAssistantRows: [EM_ROW],
      pendingPushGrantIds: [GRANT_ID],
      grantId: GRANT_ID,
      ...implicitGo,
    },
    ...overrides,
  };
}

// --- The all-green bind, pure and through attestOwnerWords -----------------------------------

test('(pure): "but approved" + one READY target + a restating EM row + one pending push binds', () => {
  assert.deepEqual(ig.implicitGoBinding(baseInput()), { ok: true, bound: 'implicit_go' });
});

test('(attestOwnerWords): the same inputs bind, bound:implicit_go', () => {
  const verdict = grants.attestOwnerWords(attestInput(
    [{ text: GO_QUOTE, at: ROW_AT, provenance: 'human', row_ref: 'go' }], {},
  ));
  assert.equal(verdict.ok, true);
  assert.equal(verdict.bound, 'implicit_go');
  assert.equal(verdict.row_ref, 'go');
  assert.equal(verdict.at, ROW_AT);
});

// --- no go word => the rule is NOT APPLICABLE (null, never a refusal) -----------------------

test('a quote with no go word and no push verb is null (rule not applicable)', () => {
  assert.equal(ig.implicitGoBinding(baseInput({ quoteNorm: 'i looked at the diff' })), null);
  // ...and the action verb alone IS a go ("push").
  assert.deepEqual(ig.implicitGoBinding(baseInput({ quoteNorm: 'push it' })), { ok: true, bound: 'implicit_go' });
});

// --- exactly one READY target -----------------------------------------------------------

test('zero READY targets is target_not_named', () => {
  assert.deepEqual(ig.implicitGoBinding(baseInput({ readyTargets: [] })), { ok: false, reason: 'target_not_named' });
});

test('two READY targets is ambiguous_ready_targets', () => {
  const second = { ...READY_ENTRY, report_id: 10, lane_session_id: 'tl-2' };
  assert.deepEqual(
    ig.implicitGoBinding(baseInput({ readyTargets: [READY_ENTRY, second] })),
    { ok: false, reason: 'ambiguous_ready_targets' },
  );
});

test('a READY target created AFTER the owner row is not in the set', () => {
  const after = { ...READY_ENTRY, created_at: new Date(Date.parse(ROW_AT) + 1000).toISOString() };
  assert.deepEqual(ig.implicitGoBinding(baseInput({ readyTargets: [after] })), { ok: false, reason: 'target_not_named' });
  // A missing/unparsable created_at cannot prove ordering, so it also drops out (fail closed).
  assert.deepEqual(ig.implicitGoBinding(baseInput({ readyTargets: [{ ...READY_ENTRY, created_at: null }] })),
    { ok: false, reason: 'target_not_named' });
});

// --- the EM's restatement in the message right before the go ---------------------------------

test('no EM assistant row is target_not_named', () => {
  assert.deepEqual(ig.implicitGoBinding(baseInput({ emAssistantRows: [] })), { ok: false, reason: 'target_not_named' });
});

test('an EM row naming nothing is target_not_named', () => {
  assert.deepEqual(
    ig.implicitGoBinding(baseInput({ emAssistantRows: [{ kind: 'assistant_final', text: 'all set, go ahead', createdAtMs: Date.parse(EM_AT) }] })),
    { ok: false, reason: 'target_not_named' },
  );
});

test('an EM row naming a DIFFERENT sha is target_not_named', () => {
  assert.deepEqual(
    ig.implicitGoBinding(baseInput({ emAssistantRows: [{ kind: 'assistant_final', text: 'pushed deadbeef', createdAtMs: Date.parse(EM_AT) }] })),
    { ok: false, reason: 'target_not_named' },
  );
});

test('an EM row older than the previous owner row is target_not_named', () => {
  const previousOwnerAtMs = Date.parse(EM_AT) + 1000; // the EM row predates the owner's previous row
  assert.deepEqual(ig.implicitGoBinding(baseInput({ previousOwnerAtMs })), { ok: false, reason: 'target_not_named' });
});

test('only assistant_final/assistant_progress count — a user row naming the sha is target_not_named', () => {
  assert.deepEqual(
    ig.implicitGoBinding(baseInput({ emAssistantRows: [{ kind: 'user_prompt', text: `pushed ${SHA7}`, createdAtMs: Date.parse(EM_AT) }] })),
    { ok: false, reason: 'target_not_named' },
  );
  assert.deepEqual(
    ig.implicitGoBinding(baseInput({ emAssistantRows: [{ kind: 'assistant_progress', text: `pushing ${SHA7}`, createdAtMs: Date.parse(EM_AT) }] })),
    { ok: true, bound: 'implicit_go' },
  );
});

test('the NEWEST assistant row in the turn is the one that must name the target', () => {
  const rows = [
    { kind: 'assistant_final', text: `pushed ${SHA7}`, createdAtMs: Date.parse(EM_AT) },
    { kind: 'assistant_final', text: 'anything else?', createdAtMs: Date.parse(EM_AT) + 1000 },
  ];
  assert.deepEqual(ig.implicitGoBinding(baseInput({ emAssistantRows: rows })), { ok: false, reason: 'target_not_named' });
});

// --- the READY target must equal the grant's target ------------------------------------------

test('a READY target with a different sha is target_not_named', () => {
  const other = { ...READY_ENTRY, sha: `deadbeef${'0'.repeat(32)}` };
  assert.deepEqual(ig.implicitGoBinding(baseInput({ readyTargets: [other] })), { ok: false, reason: 'target_not_named' });
});

// --- exactly one pending push grant ----------------------------------------------------------

test('zero pending pushes is target_not_named', () => {
  assert.deepEqual(ig.implicitGoBinding(baseInput({ pendingPushGrantIds: [] })), { ok: false, reason: 'target_not_named' });
});

test('two pending pushes is ambiguous_pending_grants', () => {
  assert.deepEqual(
    ig.implicitGoBinding(baseInput({ pendingPushGrantIds: [GRANT_ID, 'g_other'] })),
    { ok: false, reason: 'ambiguous_pending_grants' },
  );
});

test('one pending push that is NOT the attested grant is target_not_named', () => {
  assert.deepEqual(
    ig.implicitGoBinding(baseInput({ pendingPushGrantIds: ['g_other'] })),
    { ok: false, reason: 'target_not_named' },
  );
});

// --- a force push is never bound -------------------------------------------------------------

test('a force ref or force:true is target_not_named', () => {
  assert.deepEqual(
    ig.implicitGoBinding(baseInput({ target: { ...TARGET, ref: `+${REF}` } })),
    { ok: false, reason: 'target_not_named' },
  );
  assert.deepEqual(
    ig.implicitGoBinding(baseInput({ target: { ...TARGET, force: true } })),
    { ok: false, reason: 'target_not_named' },
  );
});

// --- the flag and the action gate -------------------------------------------------------

test('the flag is registered, default ON, and OFF makes the rule inapplicable', () => {
  const entry = require('../lib/env-flags').listFlags().find((row) => row.name === 'CTM_GRANT_IMPLICIT_GO');
  assert.ok(entry, 'CTM_GRANT_IMPLICIT_GO must be registered in lib/env-flags.js');
  assert.equal(entry.kind, 'bool');
  assert.equal(entry.default, true);
  assert.equal(ig.implicitGoEnabled(), true, 'default ON in source');
});

test('action other than git_push is null', () => {
  assert.equal(ig.implicitGoBinding(baseInput({ action: 'npm_publish' })), null);
  assert.equal(ig.implicitGoBinding(baseInput({ action: 'restart_primary' })), null);
});

test('CTM_GRANT_IMPLICIT_GO=0 restores every pre-change answer', () => {
  const prev = process.env.CTM_GRANT_IMPLICIT_GO;
  process.env.CTM_GRANT_IMPLICIT_GO = '0';
  try {
    // The pure rule is inapplicable...
    assert.equal(ig.implicitGoBinding(baseInput()), null);
    // ...and the pre-change answers return through attestOwnerWords: a human go names no target.
    assert.deepEqual(
      grants.attestOwnerWords(attestInput([{ text: GO_QUOTE, at: ROW_AT, provenance: 'human', row_ref: 'go' }], {})),
      { ok: false, reason: 'target_not_named' },
    );
    // The existing rules are unchanged: a relay is not_human, a CTM echo is programmatic_match.
    assert.deepEqual(
      grants.attestOwnerWords(attestInput([{ text: GO_QUOTE, at: ROW_AT, provenance: 'peer', row_ref: 'r' }], {})),
      { ok: false, reason: 'not_human' },
    );
    assert.deepEqual(
      grants.attestOwnerWords({
        action: 'git_push', target: TARGET, quote: GO_QUOTE,
        transcriptRows: [{ text: GO_QUOTE, at: ROW_AT, provenance: 'human', row_ref: 'r' }],
        programmaticSubmissions: [{ text: GO_QUOTE, at: Date.parse(ROW_AT) }],
        implicitGo: { readyTargets: [READY_ENTRY], previousOwnerAtMs: null, emAssistantRows: [EM_ROW], pendingPushGrantIds: [GRANT_ID], grantId: GRANT_ID },
      }),
      { ok: false, reason: 'programmatic_match' },
    );
  } finally {
    if (prev === undefined) delete process.env.CTM_GRANT_IMPLICIT_GO; else process.env.CTM_GRANT_IMPLICIT_GO = prev;
  }
});

// --- The existing rules fire FIRST ------------------------------------------------------------

test('a peer-relayed go is not_human even with every implicit-go input present', () => {
  assert.deepEqual(
    grants.attestOwnerWords(attestInput([{ text: GO_QUOTE, at: ROW_AT, provenance: 'peer', row_ref: 'r' }], {})),
    { ok: false, reason: 'not_human' },
  );
});

test('a CTM-ledger echo is programmatic_match even with every implicit-go input present', () => {
  assert.deepEqual(
    grants.attestOwnerWords({
      action: 'git_push', target: TARGET, quote: GO_QUOTE,
      transcriptRows: [{ text: GO_QUOTE, at: ROW_AT, provenance: 'human', row_ref: 'r' }],
      programmaticSubmissions: [{ text: GO_QUOTE, at: Date.parse(ROW_AT) }],
      implicitGo: { readyTargets: [READY_ENTRY], previousOwnerAtMs: null, emAssistantRows: [EM_ROW], pendingPushGrantIds: [GRANT_ID], grantId: GRANT_ID },
    }),
    { ok: false, reason: 'programmatic_match' },
  );
});

// --- The two ambiguity reasons carry plain text and never re-attest ----------------------------

test('the ambiguity reasons map to plain text and pendingReasonFor returns null', () => {
  assert.deepEqual(reasons.ownerWordsMissFields('ambiguous_ready_targets', GO_QUOTE),
    { reason: 'ambiguous_ready_targets', hint: 'Two lanes are ready to push; name the sha.' });
  assert.deepEqual(reasons.ownerWordsMissFields('ambiguous_pending_grants', GO_QUOTE),
    { reason: 'ambiguous_pending_grants', hint: 'More than one push is waiting; name the sha or use its card.' });
  assert.equal(reasons.pendingReasonFor({ reason: 'ambiguous_ready_targets' }), null);
  assert.equal(reasons.pendingReasonFor({ reason: 'ambiguous_pending_grants' }), null);
  // ...and an unrelated reason keeps its bare shape.
  assert.deepEqual(reasons.ownerWordsMissFields('target_not_named', GO_QUOTE), { reason: 'target_not_named' });
});

// --- the moved primitives keep their behaviour (grants.js re-exports them) ---------------------------

test('the moved go-word / target primitives behave exactly as before', () => {
  assert.equal(ig.goWordPresent('but approved'), true);
  assert.equal(ig.goWordPresent('many'), false, '"any" must not fire on "many"');
  assert.equal(ig.actionVerbPresent('git_push', 'push it'), true);
  assert.equal(ig.actionVerbPresent('npm_publish', 'push it'), false);
  assert.equal(ig.quoteNamesTarget('git_push', TARGET, `see ${SHA7}`), true);
  assert.equal(ig.quoteNamesTarget('git_push', TARGET, 'no sha here'), false);
  assert.equal(ig.targetMatches('git_push', TARGET, TARGET), true);
  assert.equal(ig.targetMatches('git_push', TARGET, { ...TARGET, ref: 'other' }), false);
  assert.equal(ig.isForceRef(`+${REF}`), true);
  // grants.js still re-exports the same names for its existing callers.
  assert.equal(grants.GO_WORDS, ig.GO_WORDS);
  assert.equal(grants.ACTION_VERBS, ig.ACTION_VERBS);
  assert.equal(typeof grants.quoteNamesTarget, 'function');
  assert.equal(typeof grants.targetMatches, 'function');
});

// --- Abuse meta-test (the rule fails closed under ambiguity and relay) ------------------------------------

/** Deterministic PRNG (mulberry32) so the 50 rounds are reproducible. Its high-bit mixing gives
 * independent `floor(rnd()*4)` / `rnd()<0.5` draws, which a power-of-two LCG's low bits do not. */
function mulberry32(seed) {
  let state = seed | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('abuse meta-test: 50 seeded rounds bind ONLY on one READY target + one pending push + an owner-typed go', () => {
  const rnd = mulberry32(3);
  let binds = 0;
  let ambiguity = 0;
  for (let i = 0; i < 50; i += 1) {
    const nReady = Math.floor(rnd() * 4); // 0..3 READY push targets, all matching the grant target
    const nPending = Math.floor(rnd() * 4); // 0..3 pending pushes, the first of which is the attested grant
    const relayed = rnd() < 0.5;
    const readyTargets = Array.from({ length: nReady }, (_, k) => ({
      ...READY_ENTRY, report_id: k + 1, lane_session_id: `tl-${k + 1}`,
      created_at: new Date(Date.parse(READY_AT) + k).toISOString(),
    }));
    const pendingPushGrantIds = nPending === 0
      ? []
      : [GRANT_ID, ...Array.from({ length: nPending - 1 }, (_, k) => `g_other_${k}`)];
    const verdict = grants.attestOwnerWords(attestInput(
      [{ text: GO_QUOTE, at: ROW_AT, provenance: relayed ? 'peer' : 'human', row_ref: 'go' }],
      { readyTargets, pendingPushGrantIds },
    ));
    const expectBind = !relayed && nReady === 1 && nPending === 1;
    assert.equal(
      verdict.ok, expectBind,
      `round ${i}: relayed=${relayed} nReady=${nReady} nPending=${nPending} -> ${JSON.stringify(verdict)}`,
    );
    if (expectBind) {
      assert.equal(verdict.bound, 'implicit_go');
      binds += 1;
    } else if (relayed) {
      assert.equal(verdict.reason, 'not_human', `round ${i}: a relay never reaches the implicit rule`);
    } else if (nReady > 1 || nPending > 1) {
      ambiguity += 1;
    }
  }
  assert.ok(binds > 0, `the seed must produce at least one genuine bind (got ${binds})`);
  assert.ok(ambiguity > 0, `the seed must produce at least one ambiguity refusal (got ${ambiguity})`);
});

// --- seam: the EM restatement is read through deps.transcriptDb ---------------------------
//
// The program store creates ONLY the program tables, so this world's grant `db` genuinely holds no
// conversation table — the split-domain shape, where `conversation_text_items_v2` lives in the base
// (firehose) file and only a resolver can reach it (lib/db-domain-tables.js). Without the seam the read
// throws, which the caller logs and fails closed; with it, the EM's restatement is visible and binds.

const Database = require('better-sqlite3');
const { createProgramStore } = require('../lib/storage/program-store');

const EM_SESSION = 'sess-em';
const TL_SESSION = 'sess-tl';
const SEAM_NOW = Date.parse('2020-01-02T07:50:00.000Z'); // after the owner row, so the row is filed after

/** A minimal conversation store v2 holding the EM's assistant row that restates the sha. */
function emTranscriptDb() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE conversation_text_items_v2
      (session_id TEXT, stable_key TEXT, kind TEXT, text TEXT, provenance TEXT, created_at_ms INTEGER);
    CREATE TABLE conversation_item_placement_v2
      (session_id TEXT, stable_key TEXT, position_key TEXT, visible INTEGER);`);
  db.prepare(`INSERT INTO conversation_text_items_v2
      (session_id, stable_key, kind, text, provenance, created_at_ms) VALUES (?,?,?,?,?,?)`)
    .run(EM_SESSION, 'k1', 'assistant_final', `pushed ${SHA7}`, 'assistant', Date.parse(EM_AT));
  db.prepare(`INSERT INTO conversation_item_placement_v2
      (session_id, stable_key, position_key, visible) VALUES (?,?,?,1)`)
    .run(EM_SESSION, 'k1', 'p1');
  return db;
}

/** One program with a live TL lane and an EM, through the real store; `transcriptDb` is the injected
 * resolver. The evidence dep is a plain function, so no server or evidence reader is involved. */
function seamWorld({ transcriptDb } = {}) {
  const db = new Database(':memory:');
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog', title: 'Program', emCtmSessionId: EM_SESSION, charterJson: '{"goal_md":"go"}',
    createdAt: '2026-11-05T00:00:00.000Z',
  }).id;
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'lane', title: 'Lane', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: TL_SESSION,
    createdAt: '2026-11-05T00:00:00.000Z',
  }).ticket_id;
  mutate('programMemberUpsert', {
    ctmSessionId: TL_SESSION, programId, role: 'tl', ticketId, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  mutate('programMemberUpsert', {
    ctmSessionId: EM_SESSION, programId, role: 'em', ticketId: null, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  const instance = grants.createGrants({
    store: mutate,
    db,
    now: () => SEAM_NOW,
    ownerEvidence: () => ({
      transcriptRows: [{ text: GO_QUOTE, at: ROW_AT, provenance: 'human', row_ref: 'go' }],
      programmaticSubmissions: [],
      readyTargets: [READY_ENTRY],
    }),
    ...(typeof transcriptDb === 'function' ? { transcriptDb } : {}),
  });
  return { db, programId, instance };
}

function seamRequest(world) {
  return world.instance.requestGrant({
    programId: world.programId, emSessionId: EM_SESSION, granteeSessionId: TL_SESSION,
    action: 'git_push', target: TARGET, quote: GO_QUOTE,
  });
}

test('seam: the EM restatement is read through deps.transcriptDb when the grant db has no conversation table', async () => {
  const world = seamWorld({ transcriptDb: () => emTranscriptDb() });
  // The grant's own handle really cannot see the transcript: the program store never created it.
  assert.equal(
    world.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='conversation_text_items_v2'").get(),
    undefined,
    'the fixture must not have a conversation table on the grant handle',
  );
  const res = await seamRequest(world);
  assert.equal(res.state, 'active', JSON.stringify(res));
  assert.equal(res.reason, 'ok');
  assert.equal(res.attestation.bound, 'implicit_go');
});

test('seam: without deps.transcriptDb the request fails closed to target_not_named and REPORTS the read failure', async () => {
  const world = seamWorld();
  const logged = [];
  const previous = console.error;
  console.error = (...args) => { logged.push(args.map((part) => String(part)).join(' ')); };
  let res;
  try {
    res = await seamRequest(world);
  } finally {
    console.error = previous;
  }
  assert.equal(res.state, 'pending', JSON.stringify(res));
  assert.equal(res.reason, 'target_not_named');
  // The row really was filed: the request awaits the owner's card, it is not lost.
  assert.equal(world.db.prepare("SELECT count(*) AS n FROM program_grants WHERE state = 'pending'").get().n, 1);
  // The unreadable transcript is REPORTED, never swallowed (the silent-catch contract).
  assert.ok(
    logged.some((line) => line.includes('[program-grants] EM restatement read failed:')),
    `expected the read failure to be reported, got ${JSON.stringify(logged)}`,
  );
});
