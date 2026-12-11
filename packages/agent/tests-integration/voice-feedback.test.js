'use strict';

// Learning the owner's preferences from the owner's OWN feedback on drafts.
//
// Integration tier: every case drives the REAL module over a REAL migrated brain (tests/helpers/
// temp-brain-db `cloneDb`) and a fixture CTM store (better-sqlite3, temp file). No network, no live
// brain, no live CTM: the extractor is always a STUB `complete`, so no model is ever called.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { cloneDb } = require('../tests/helpers/temp-brain-db');
const brain = require('../brain');
const voiceFeedback = require('../memory/voice-feedback');
const writingPairs = require('../memory/writing-pairs');
const writingPack = require('../memory/writing-pack');

// The custody machinery the production ingest uses to retain a PROVED owner turn: the real binder, the
// real authority revision and the real trusted-projection split — never a hand-written `proved` blob.
const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
const { computeAuthorityRevision } = require('@memda/shared/agent-memory-origin-authority');
const { encodeSourceFence, bindPromptOrigins } = require('@memda/shared/agent-memory-source-binding');
const { commitConversationProjectionV2 } = require('../memory/conversation-projection-v2');
const { splitTrustedProjectionPage } = require('../memory/conversation-projection-custody');

const ANNOUNCE_PROMPT = 'Write a short announcement email to the team about the office move.';
const DRAFT = 'Hi all,\n\nWe will permanently leave the Riverside office at the end of the quarter and move '
  + 'every team to the downtown hub. Badge access changes the week before, and the facilities team will '
  + 'publish the floor plan once the movers confirm the schedule.\n\nThanks for bearing with us.';
const FEEDBACK = '1. don\'t use the word "permanently". Just remove it is ok.';
const PII_PARAGRAPH = 'Reach the facilities desk at 555-010-0199 any time after lunch today for the badge.';

let dir;
let custodySeq = 0;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-voice-feedback-'));
});

after(() => {
  try { brain.closeDb(true); } catch { /* expected: a fixture handle that was already released */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

function freshBrain(name) {
  try { brain.closeDb(true); } catch { /* expected: the previous fixture handle was already released */ }
  return cloneDb(dir, { name: `${name}.db` });
}

// --- CTM fixture (the two tables this module reads) -----------------------------------------------

function ctmFixture(name) {
  const db = new Database(path.join(dir, `${name}.ctm.db`));
  db.exec(`
    CREATE TABLE conversation_text_items_v2 (
      item_id INTEGER PRIMARY KEY,
      stable_key TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL
    );
    CREATE TABLE agent_doc_snapshots (
      source_path TEXT NOT NULL,
      call_key TEXT NOT NULL,
      session_id TEXT NOT NULL,
      doc_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      at_ms INTEGER NOT NULL,
      PRIMARY KEY (source_path, call_key)
    );
  `);
  return db;
}

function insertItem(db, row) {
  db.prepare(
    `INSERT INTO conversation_text_items_v2
       (item_id, stable_key, session_id, turn_id, kind, text, created_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.item_id, `key-${row.item_id}`, row.session_id, row.turn_id || `turn-${row.item_id}`,
    row.kind || 'user_prompt', row.text, row.created_at_ms);
}

function insertSnapshot(db, row) {
  db.prepare(
    `INSERT INTO agent_doc_snapshots (source_path, call_key, session_id, doc_id, kind, text, at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.source_path || '/t.jsonl', row.call_key, row.session_id, row.doc_id, row.kind, row.text, row.at_ms);
}

// One owner-prose session: the prompt that anchors it, the agent's draft, then the owner's reply.
function announcementSession(db, { sessionId = 'voice-sess-a', at = 1_700_000_000_000, feedback = FEEDBACK,
  draft = DRAFT, feedbackItemId = 3 } = {}) {
  insertItem(db, { item_id: feedbackItemId - 2, session_id: sessionId, turn_id: 't1', text: ANNOUNCE_PROMPT, created_at_ms: at });
  insertItem(db, {
    item_id: feedbackItemId - 1, session_id: sessionId, turn_id: 't1', kind: 'assistant_final',
    text: draft, created_at_ms: at + 1000,
  });
  insertItem(db, { item_id: feedbackItemId, session_id: sessionId, turn_id: 't2', text: feedback, created_at_ms: at + 2000 });
  return { sessionId, feedbackItemId, at };
}

// A RETAINED, custody-proved owner turn under `sessionId` — the production ingest shape (see
// tests-integration/helpers/owner-voice-fixture.js). writing-pack.js proves a rule from its stored
// reference: a `ctm:<root>` reference is read as a SESSION SCOPE, so the session that holds the
// custody has to be the one the stored reference names.
function commitProvedOwnerPrompt(sessionId, text) {
  custodySeq += 1;
  const sourceId = `src-vf-${custodySeq}`;
  const fingerprint = 'f'.repeat(64);
  const start = 100 + custodySeq * 9000;
  const end = start + text.length;
  const answerEnd = end + 'acknowledged'.length;
  const key = `vf-prompt-${custodySeq}`;
  const origin = {
    origin_id: `vf-origin-${custodySeq}`, ctm_session_id: sessionId, provider_session_id: `${sessionId}-prov`,
    process_generation: 1, actor: 'owner', source: 'owner_ui', submission_id: null,
    text_sha256: sourceTextSha256(text),
    source_cursor: encodeSourceFence({ v: 1, unit: 'byte', source_id: sourceId, source_fingerprint: fingerprint, position: start }),
    coverage_epoch: `epoch-vf-${custodySeq}`,
    source_repository_id: null, source_memory_repository_id: null, matched_stable_key: null, created_at_ms: 7,
  };
  origin.authority_revision = computeAuthorityRevision(origin);
  const bound = bindPromptOrigins({
    items: [
      { stable_key: key, kind: 'user_prompt', text, source_position_start: start, source_position_end: end },
      {
        stable_key: `${key}-answer`, kind: 'assistant_final', text: 'acknowledged',
        source_position_start: end, source_position_end: answerEnd,
      },
    ],
    origins: [origin],
    window_complete: true, window_start: 0, window_end: answerEnd, position_unit: 'byte',
    source_id: sourceId, source_fingerprint: fingerprint,
    ctm_session_id: sessionId, provider_session_id: `${sessionId}-prov`,
  });
  assert.equal(bound.state, 'ok', `the custody window was refused: ${bound.reason}`);
  const item = {
    stableKey: key, sessionId, turnId: `turn-${key}`, kind: 'user_prompt', text, provenance: 'human',
    provider: 'claude', model: null, createdAtMs: 1_000,
    positionKey: String(custodySeq).padStart(20, '0'),
  };
  commitConversationProjectionV2(brain.getDb(), [item], {
    trustedProjectionBindings: splitTrustedProjectionPage(
      [{ ...item, authority: bound.entries.get(key).authority_json }], { originSchema: 1 },
    ).bindings,
  });
  // The note store proves a stated rule only from a prompt CTM's own feed delivered, which the
  // subscriber records as origin `ctm` (the production ingest shape; the delivery test seeds the same).
  brain.getDb().prepare(
    "INSERT OR REPLACE INTO conversation_projection_origins_v2(stable_key, origin) VALUES (?, 'ctm')",
  ).run(key);
}

// --- stubs -----------------------------------------------------------------------------------------

function stubComplete(payload) {
  return async () => JSON.stringify(payload);
}

function ruleRows() {
  return brain.getDb()
    .prepare("SELECT id, content, metadata FROM memories WHERE source = 'memda-writing' AND memory_type = 'writing_rule'")
    .all()
    .map((row) => ({ id: row.id, content: row.content, meta: JSON.parse(row.metadata) }));
}

function pairRows() {
  return brain.getDb()
    .prepare("SELECT id, content, metadata FROM memories WHERE source = 'memda-writing' AND memory_type = 'writing_pair'")
    .all()
    .map((row) => ({ id: row.id, content: row.content, meta: JSON.parse(row.metadata) }));
}

// The pack the check reads: real selector, real evidence gate over the fixture brain. `deps` injects
// the embedder so the scorer never reaches a provider.
function packRules(args = {}) {
  return writingPack.buildVoicePack({ genre: '', surface: 'email', ...args }).rules;
}

// ------------------------------------------------------------------------------------------------
// -- a rule the owner states becomes a rule the CHECK applies

describe('a verified rule reaches the pack and fires as a rule_dont violation', () => {
  test('the owner\'s "permanently" correction becomes one proved writing_rule that the check enforces', async () => {
    freshBrain('stated-rule');
    const ctm = ctmFixture('stated-rule');
    const session = announcementSession(ctm);
    // The rule's stored reference is `ctm:<session_id>`: writing-pack reads a ctm: ref as a SESSION scope.
    commitProvedOwnerPrompt(String(session.sessionId), FEEDBACK);

    const exchanges = voiceFeedback.selectExchanges(ctm, { sinceMs: session.at - 1 });
    assert.equal(exchanges.length, 1, 'one draft -> owner reply exchange');
    const exchange = exchanges[0];
    assert.equal(exchange.draft_item_id, session.feedbackItemId - 1);
    assert.equal(exchange.feedback_item_id, session.feedbackItemId);
    assert.equal(exchange.surface, 'email');
    assert.equal(exchange.genre, 'announcement');

    const extracted = await voiceFeedback.extractFeedback(exchange, {
      complete: stubComplete({
        rules: [{ text: 'Do not use "permanently".', avoid: ['permanently'], evidence_quote: 'don\'t use the word "permanently"' }],
        rewrites: [],
      }),
    });
    assert.equal(extracted.llm_error, false);
    const stored = await voiceFeedback.storeFeedback(brain.getDb(), exchange, extracted, {
      recordEditPair: writingPairs.recordEditPair,
    });
    assert.deepEqual(stored, { rules: 1, rules_unproved: 0, rewrites: 0, rewrites_unverified: 0, llm_error: 0 });

    // With the writing-rules flag ON (its default) the rule is a STATED writing NOTE, the
    // same store the pack and the check read — a legacy `writing_rule` row would never be served.
    const rules = packRules();
    assert.equal(rules.length, 1, 'the proved rule is served by the pack');
    assert.equal(rules[0].origin, 'stated');
    // A stated rule is the OWNER's own words (the evidence quote, located in their retained prompt),
    // never the extractor's paraphrase of them.
    assert.equal(rules[0].summary, 'don\'t use the word "permanently"');
    assert.equal(rules[0].surface, 'email');
    assert.deepEqual(rules[0].avoid, ['permanently'], 'the owner\'s own phrase rides the note');
    assert.equal(ruleRows().length, 0, 'no legacy writing_rule row is written while the flag is on');

    // END TO END: the check enforces the owner's own stated prohibition.
    const checked = await writingPack.runWritingCheck(
      { draft: 'The team will permanently leave the Riverside office.', genre: '', surface: 'email' },
      { embed: async () => null },
    );
    assert.equal(checked.ok, false);
    assert.ok(
      checked.violations.some((violation) => violation.code === 'rule_dont' && /permanently/.test(violation.detail)),
      `expected a rule_dont violation, got ${JSON.stringify(checked.violations)}`,
    );
  });

  test('flag off: the same rule is the legacy writing_rule row', async () => {
    freshBrain('stated-rule-flagoff');
    const ctm = ctmFixture('stated-rule-flagoff');
    const session = announcementSession(ctm);
    const exchange = voiceFeedback.selectExchanges(ctm, { sinceMs: 0 })[0];
    const extracted = {
      rules: [{ text: 'Do not use "permanently".', avoid: ['permanently'], evidence_quote: 'don\'t use the word "permanently"' }],
      rewrites: [],
      llm_error: false,
    };
    const saved = process.env.MEMDA_WRITING_RULES;
    process.env.MEMDA_WRITING_RULES = '0';
    try {
      const stored = await voiceFeedback.storeFeedback(brain.getDb(), exchange, extracted, {});
      assert.equal(stored.rules, 1);
      const rows = ruleRows();
      assert.equal(rows.length, 1, 'the rollback path still writes the legacy writing_rule row');
      assert.deepEqual(rows[0].meta.avoid, ['permanently']);
      assert.equal(rows[0].meta.origin, 'draft_feedback');
      assert.equal(rows[0].meta.evidence_ref, `ctm:${session.sessionId}`);
    } finally {
      if (saved === undefined) delete process.env.MEMDA_WRITING_RULES; else process.env.MEMDA_WRITING_RULES = saved;
    }
  });

  test('the second run does not store the same (session, quote) twice', async () => {
    freshBrain('stated-rule-dedupe');
    const ctm = ctmFixture('stated-rule-dedupe');
    const session = announcementSession(ctm);
    commitProvedOwnerPrompt(String(session.sessionId), FEEDBACK);
    const exchange = voiceFeedback.selectExchanges(ctm, { sinceMs: 0 })[0];
    const extracted = {
      rules: [{ text: 'Do not use "permanently".', avoid: ['permanently'], evidence_quote: 'don\'t use the word "permanently"' }],
      rewrites: [],
      llm_error: false,
    };
    const first = await voiceFeedback.storeFeedback(brain.getDb(), exchange, extracted, {});
    const second = await voiceFeedback.storeFeedback(brain.getDb(), exchange, extracted, {});
    assert.equal(first.rules, 1);
    assert.equal(second.rules, 0, 'same session + same quote is one note (the store replays it)');
    assert.equal(packRules().length, 1);
  });
});

// ------------------------------------------------------------------------------------------------
// -- verification is substring-based, never the model's word

describe('an avoid phrase and an evidence quote are kept only if the owner\'s bytes carry them', () => {
  test('an avoid phrase absent from the draft is dropped, and the rule stays a note', async () => {
    freshBrain('avoid-dropped');
    const ctm = ctmFixture('avoid-dropped');
    const session = announcementSession(ctm);
    commitProvedOwnerPrompt(String(session.sessionId), FEEDBACK);
    const exchange = voiceFeedback.selectExchanges(ctm, { sinceMs: 0 })[0];

    const extracted = await voiceFeedback.extractFeedback(exchange, {
      complete: stubComplete({
        rules: [{ text: 'Keep it plain.', avoid: ['never appears in draft'], evidence_quote: 'don\'t use the word "permanently"' }],
        rewrites: [],
      }),
    });
    const stored = await voiceFeedback.storeFeedback(brain.getDb(), exchange, extracted, {});
    assert.equal(stored.rules, 1);
    assert.equal(stored.rules_unproved, 0);
    const rules = packRules();
    assert.equal(rules.length, 1, 'the rule is a note the pack serves');
    assert.deepEqual(rules[0].avoid, [], 'a phrase the owner did not write is dropped, never stored as an avoid');
    assert.equal(ruleRows().length, 0, 'flag on: it is a stated note, not a legacy row');

    const checked = await writingPack.runWritingCheck(
      { draft: 'A plain draft with nothing to flag in it.', genre: '', surface: 'email' },
      { embed: async () => null },
    );
    assert.equal(checked.violations.some((violation) => violation.code === 'rule_dont'), false,
      'an avoid-less rule is a note, never a violation');
    // The rule is still VISIBLE to the caller through the check result's own `rules` key (the same
    // rendered lines the pack renders), which is where an avoid-less stated rule is reported now.
    assert.ok(checked.rules.some((line) => /don't use the word "permanently"/.test(line)),
      'it is still shown as a rule, in the owner\'s own words');
    assert.equal(checked.rules.some((line) => /Keep it plain/.test(line)), false, 'the paraphrase is not stored');
  });

  test('an invented evidence quote stores nothing and counts as unproved', async () => {
    freshBrain('quote-unverified');
    const ctm = ctmFixture('quote-unverified');
    announcementSession(ctm);
    const exchange = voiceFeedback.selectExchanges(ctm, { sinceMs: 0 })[0];

    const extracted = await voiceFeedback.extractFeedback(exchange, {
      complete: stubComplete({
        rules: [{ text: 'The owner said this.', avoid: [], evidence_quote: 'the owner definitely said these exact words' }],
        rewrites: [],
      }),
    });
    const stored = await voiceFeedback.storeFeedback(brain.getDb(), exchange, extracted, {});
    assert.deepEqual(stored, { rules: 0, rules_unproved: 1, rewrites: 0, rewrites_unverified: 0, llm_error: 0 });
    assert.equal(ruleRows().length, 0, 'nothing is stored from an unverifiable quote');
  });

  test('a malformed extractor reply is counted as llm_error and stores nothing', async () => {
    freshBrain('malformed-reply');
    const ctm = ctmFixture('malformed-reply');
    announcementSession(ctm);
    const exchange = voiceFeedback.selectExchanges(ctm, { sinceMs: 0 })[0];

    const extracted = await voiceFeedback.extractFeedback(exchange, { complete: async () => 'not json at all' });
    assert.deepEqual(extracted, { rules: [], rewrites: [], llm_error: true });
    const stored = await voiceFeedback.storeFeedback(brain.getDb(), exchange, extracted, {});
    assert.equal(stored.llm_error, 1);
    assert.equal(ruleRows().length, 0);
  });
});

// ------------------------------------------------------------------------------------------------
// -- the owner's replacement wording becomes a `correction` pair

describe('a verified rewrite becomes a correction pair', () => {
  test('both sides verified -> one writing_pair with origin correction', async () => {
    freshBrain('correction-pair');
    const ctm = ctmFixture('correction-pair');
    const session = announcementSession(ctm);
    const exchange = voiceFeedback.selectExchanges(ctm, { sinceMs: 0 })[0];

    const extracted = await voiceFeedback.extractFeedback(exchange, {
      complete: stubComplete({
        rules: [],
        rewrites: [{ draft_span: 'We will permanently leave the Riverside office', owner_text: 'Just remove it is ok' }],
      }),
    });
    const stored = await voiceFeedback.storeFeedback(brain.getDb(), exchange, extracted, {
      recordEditPair: writingPairs.recordEditPair,
    });
    assert.equal(stored.rewrites, 1);
    assert.equal(stored.rewrites_unverified, 0);
    const pairs = pairRows();
    assert.equal(pairs.length, 1);
    assert.equal(pairs[0].meta.origin, 'correction');
    assert.equal(pairs[0].meta.register, 'message');
    assert.equal(pairs[0].meta.neutral, 'We will permanently leave the Riverside office');
    assert.equal(pairs[0].content, 'Just remove it is ok');
    assert.equal(pairs[0].meta.ref, `ctm:${session.feedbackItemId}`);
  });

  test('a span the draft does not carry is refused and counted', async () => {
    freshBrain('correction-unverified');
    const ctm = ctmFixture('correction-unverified');
    announcementSession(ctm);
    const exchange = voiceFeedback.selectExchanges(ctm, { sinceMs: 0 })[0];
    const stored = await voiceFeedback.storeFeedback(brain.getDb(), exchange, {
      rules: [],
      rewrites: [{ draft_span: 'a sentence the draft never contained', owner_text: 'Just remove it is ok' }],
      llm_error: false,
    }, { recordEditPair: writingPairs.recordEditPair });
    assert.equal(stored.rewrites, 0);
    assert.equal(stored.rewrites_unverified, 1);
    assert.equal(pairRows().length, 0);
  });
});

// ------------------------------------------------------------------------------------------------
// -- revoking the rule removes it from the next pack

describe('revokeVoice removes the rule from the next pack', () => {
  test('revoked_at retires the stored rule', async () => {
    freshBrain('revoke-rule');
    const ctm = ctmFixture('revoke-rule');
    const session = announcementSession(ctm);
    commitProvedOwnerPrompt(String(session.sessionId), FEEDBACK);
    const exchange = voiceFeedback.selectExchanges(ctm, { sinceMs: 0 })[0];
    const extracted = await voiceFeedback.extractFeedback(exchange, {
      complete: stubComplete({
        rules: [{ text: 'Do not use "permanently".', avoid: ['permanently'], evidence_quote: 'don\'t use the word "permanently"' }],
        rewrites: [],
      }),
    });
    await voiceFeedback.storeFeedback(brain.getDb(), exchange, extracted, {});
    const served = packRules();
    assert.equal(served.length, 1);
    assert.equal(ruleRows().length, 0, 'flag on: the rule is a stated note');

    // writing-pack.js exposes revocation through the one record door's `revoke` kind
    // (its own `revokeVoice` is private). The rule is a NOTE now, so the revoke falls back to the
    // note's own remove path — the SAME one `memda_writing_rule {action:'remove'}` uses — and both
    // the pack and the check stop serving it. The call is async (the note path is).
    const byId = served[0].id;
    const revoked = await writingPack.recordVoice({ kind: 'revoke', target_id: byId });
    assert.deepEqual(revoked, { ok: true, id: byId });
    assert.deepEqual(packRules(), [], 'the next pack no longer carries it');
    const checked = await writingPack.runWritingCheck(
      { draft: 'The team will permanently leave the Riverside office.', genre: '', surface: 'email' },
      { embed: async () => null },
    );
    assert.equal(checked.violations.some((violation) => violation.code === 'rule_dont'), false,
      'the check no longer enforces the removed rule');
  });
});

// ------------------------------------------------------------------------------------------------
// -- Doc snapshots become edit pairs

describe('docEditPairs reads the owner\'s edits out of CTM\'s snapshots', () => {
  const P1 = 'Office move update for the whole team.';
  const P2 = 'We will close the Riverside office at the end of the quarter and move every team to the downtown hub.';
  const P2_EDITED = 'We will shut the Riverside office at the end of the quarter and move every team to the downtown hub.';
  const P3 = 'Badge access changes the week before the move.';

  function docFixture(name, { withWriteBetween = false } = {}) {
    const ctm = ctmFixture(name);
    const session = announcementSession(ctm);
    const textA = [P1, P2, P3].join('\n');
    const textB = [P1, P2_EDITED, P3].join('\n');
    insertSnapshot(ctm, { call_key: 'w1', session_id: session.sessionId, doc_id: 'doc-1', kind: 'write', text: textA, at_ms: session.at + 3000 });
    if (withWriteBetween) {
      // A read-back, then an AGENT write, then the changed read-back: the difference is the agent's.
      insertSnapshot(ctm, { call_key: 'r0', session_id: session.sessionId, doc_id: 'doc-1', kind: 'read', text: textA, at_ms: session.at + 4000 });
      insertSnapshot(ctm, { call_key: 'w2', session_id: session.sessionId, doc_id: 'doc-1', kind: 'write', text: textB, at_ms: session.at + 5000 });
      insertSnapshot(ctm, { call_key: 'r2', session_id: session.sessionId, doc_id: 'doc-1', kind: 'read', text: textB, at_ms: session.at + 6000 });
      return { ctm, session };
    }
    insertSnapshot(ctm, { call_key: 'r1', session_id: session.sessionId, doc_id: 'doc-1', kind: 'read', text: textB, at_ms: session.at + 3000 + 1000 });
    return { ctm, session };
  }

  test('one changed paragraph between two snapshots with no agent write between them', async () => {
    freshBrain('doc-pairs');
    const { ctm, session } = docFixture('doc-pairs');
    const result = await voiceFeedback.docEditPairs({
      ctmDb: ctm, brainDb: brain.getDb(), sinceMs: session.at - 1, recordEditPair: writingPairs.recordEditPair,
    });
    assert.equal(result.pairs, 1);
    const pairs = pairRows();
    assert.equal(pairs.length, 1);
    assert.equal(pairs[0].meta.origin, 'edit');
    assert.equal(pairs[0].meta.register, 'document');
    assert.equal(pairs[0].meta.neutral, P2);
    assert.equal(pairs[0].content, P2_EDITED);
    assert.equal(pairs[0].meta.ref, 'doc:doc-1:r1');
  });

  test('an agent write between the two read-backs produces no pair', async () => {
    freshBrain('doc-pairs-write-between');
    const { ctm, session } = docFixture('doc-pairs-write-between', { withWriteBetween: true });
    const result = await voiceFeedback.docEditPairs({
      ctmDb: ctm, brainDb: brain.getDb(), sinceMs: session.at - 1, recordEditPair: writingPairs.recordEditPair,
    });
    assert.equal(result.pairs, 0);
    assert.equal(pairRows().length, 0);
  });

  test('a paragraph carrying personal data is never paired', async () => {
    freshBrain('doc-pairs-pii');
    const ctm = ctmFixture('doc-pairs-pii');
    const session = announcementSession(ctm);
    insertSnapshot(ctm, { call_key: 'w1', session_id: session.sessionId, doc_id: 'doc-2', kind: 'write', text: P1, at_ms: session.at + 3000 });
    insertSnapshot(ctm, { call_key: 'r1', session_id: session.sessionId, doc_id: 'doc-2', kind: 'read', text: P1, at_ms: session.at + 3100 });
    insertSnapshot(ctm, { call_key: 'w2', session_id: session.sessionId, doc_id: 'doc-2', kind: 'write', text: `${P1}\n${PII_PARAGRAPH}`, at_ms: session.at + 3200 });
    insertSnapshot(ctm, { call_key: 'r2', session_id: session.sessionId, doc_id: 'doc-2', kind: 'read', text: `${P1}\n${PII_PARAGRAPH} for the badge desk`, at_ms: session.at + 3300 });
    const result = await voiceFeedback.docEditPairs({
      ctmDb: ctm, brainDb: brain.getDb(), sinceMs: session.at - 1, recordEditPair: writingPairs.recordEditPair,
    });
    assert.equal(result.pairs, 0, 'a paragraph with structured personal data is skipped');
    assert.equal(pairRows().length, 0);
  });

  test('a CTM store without agent_doc_snapshots answers with a gap, not a throw', async () => {
    const bare = new Database(path.join(dir, 'bare.ctm.db'));
    bare.exec('CREATE TABLE conversation_text_items_v2 (item_id INTEGER PRIMARY KEY)');
    const result = await voiceFeedback.docEditPairs({ ctmDb: bare, brainDb: brain.getDb(), sinceMs: 0, recordEditPair: () => ({ ok: true }) });
    assert.equal(result.skipped, 'no_snapshots');
    assert.equal(result.pairs, 0);
    bare.close();
  });
});

// ------------------------------------------------------------------------------------------------
// selectExchanges -- scope, pastes, and the truncation guards

describe('selectExchanges scope rules', () => {
  test('a session outside its owner-prose window, and a pasted block, produce no exchange', () => {
    freshBrain('select-scope');
    const ctm = ctmFixture('select-scope');
    const at = 1_700_000_000_000;
    insertItem(ctm, { item_id: 1, session_id: 'sess-late', turn_id: 't1', text: ANNOUNCE_PROMPT, created_at_ms: at });
    insertItem(ctm, { item_id: 2, session_id: 'sess-late', turn_id: 't1', kind: 'assistant_final', text: DRAFT, created_at_ms: at + 1000 });
    // 25 h after the last owner-prose prompt: outside the 24 h window.
    insertItem(ctm, { item_id: 3, session_id: 'sess-late', turn_id: 't2', text: FEEDBACK, created_at_ms: at + 25 * 3600 * 1000 });
    insertItem(ctm, { item_id: 4, session_id: 'sess-paste', turn_id: 't1', text: ANNOUNCE_PROMPT, created_at_ms: at });
    insertItem(ctm, { item_id: 5, session_id: 'sess-paste', turn_id: 't1', kind: 'assistant_final', text: DRAFT, created_at_ms: at + 1000 });
    insertItem(ctm, { item_id: 6, session_id: 'sess-paste', turn_id: 't2', text: '<pasted_content>a transcript paste</pasted_content>', created_at_ms: at + 2000 });
    // A coding session is never read at all.
    insertItem(ctm, { item_id: 7, session_id: 'sess-code', turn_id: 't1', text: 'fix the failing test in voice-feedback.js', created_at_ms: at });
    insertItem(ctm, { item_id: 8, session_id: 'sess-code', turn_id: 't1', kind: 'assistant_final', text: DRAFT, created_at_ms: at + 1000 });
    insertItem(ctm, { item_id: 9, session_id: 'sess-code', turn_id: 't2', text: 'still failing, try again', created_at_ms: at + 2000 });

    assert.deepEqual(voiceFeedback.selectExchanges(ctm, { sinceMs: at - 1 }), []);
    ctm.close();
  });

  test('a short draft is not an exchange', () => {
    freshBrain('select-short');
    const ctm = ctmFixture('select-short');
    announcementSession(ctm, { draft: 'Short draft.' });
    assert.deepEqual(voiceFeedback.selectExchanges(ctm, { sinceMs: 0 }), []);
    ctm.close();
  });
});

// ------------------------------------------------------------------------------------------------
// -- the descriptor, the flag, and the guards

describe('job descriptor, flag gate, and the no-cue guard', () => {
  test('the flag off claims no home slot; on, it runs the scan', async () => {
    const previous = process.env.MEMDA_VOICE_FEEDBACK;
    const homeCalls = [];
    const seen = [];
    try {
      process.env.MEMDA_VOICE_FEEDBACK = '0';
      const off = writingPairs.voiceFeedbackJobDescriptor({
        runIfHome: (name, fn) => { homeCalls.push(name); return fn(); },
        deps: { runVoiceFeedback: async () => ({ ran: true }) },
        log: { log: () => {}, error: () => {} },
      });
      assert.equal(off.name, 'voice-feedback');
      // The input is THIS node's CTM store, so the job declares 'host' and is never gated by
      // the derivation home — every node runs its own scan.
      assert.equal(off.placement, 'host');
      assert.equal(off.networkClass, 'llm');
      assert.equal(off.pool, 'llm_background');
      assert.equal(off.intervalMs, 24 * 60 * 60 * 1000);
      assert.equal(off.startDelayMs, 25 * 60 * 1000);
      assert.deepEqual(await off.run(), { skipped: 'flag_off' });
      assert.deepEqual(homeCalls, [], 'an off flag claims no home slot');

      delete process.env.MEMDA_VOICE_FEEDBACK;
      const on = writingPairs.voiceFeedbackJobDescriptor({
        runIfHome: (name, fn) => { homeCalls.push(name); return fn(); },
        deps: { runVoiceFeedback: async (args) => { seen.push(args); return { ran: true }; } },
        log: { log: () => {}, error: () => {} },
      });
      assert.deepEqual(await on.run(), { ran: true });
      assert.deepEqual(homeCalls, [], 'a host job is never gated by the derivation home');
      assert.equal(typeof seen[0].deps.recordEditPair, 'function', 'the pair door is wired by this file');
    } finally {
      if (previous === undefined) delete process.env.MEMDA_VOICE_FEEDBACK;
      else process.env.MEMDA_VOICE_FEEDBACK = previous;
    }
  });

  test('registerWritingPairsJob registers it beside the existing jobs', () => {
    const registered = [];
    writingPairs.registerWritingPairsJob({ scheduler: { register: (descriptor) => registered.push(descriptor) }, runIfHome: () => null });
    // These ride the same call: `route-examples` (placement host, so it is NOT passed
    // the runIfHome gate) and `router-calibration` (placement home, so it is) are appended after
    // voice-feedback. The list is the registration ORDER, which is what main() gets.
    // The daily rule job rides the same call and is appended LAST, so every descriptor above keeps
    // its relative order and its own gate exactly as pinned here. `writing-pairs-build` left
    // this list — it is worker-routed now, so memory/memory-jobs.js::registerMemoryJobs registers it.
    assert.deepEqual(registered.map((descriptor) => descriptor.name),
      ['voice-freshness', 'voice-feedback', 'route-examples', 'router-calibration', 'writing-rules', 'routing-rules']);
  });

  test('the copied constants still match the modules that own them', () => {
    assert.equal(voiceFeedback.VOICE_SOURCE, writingPack.VOICE_SOURCE);
    assert.equal(voiceFeedback.RULE_TYPE, writingPack.RULE_TYPE);
    assert.equal(voiceFeedback.EDIT_PAIR_MAX_CHARS, writingPairs.EDIT_PAIR_MAX_CHARS);
    const acceptedFinals = require('../memory/accepted-finals');
    assert.equal(voiceFeedback.EDIT_PAIR_MIN_OVERLAP, acceptedFinals.EDIT_PAIR_MIN_OVERLAP);
    assert.equal(voiceFeedback.EDIT_PAIR_MAX_OVERLAP, acceptedFinals.EDIT_PAIR_MAX_OVERLAP);
  });

  test('no-cue guard: this path never consults the correction cue regex', () => {
    const raw = fs.readFileSync(path.join(__dirname, '..', 'memory', 'voice-feedback.js'), 'utf8');
    // Comments are allowed to NAME the cue route that was retired (the header explains why); CODE is
    // not allowed to reach for it.
    const code = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
    assert.equal(/matchVoiceCorrection/.test(code), false);
    assert.equal(/extractQuotedRewrite/.test(code), false);
    assert.equal(/CORRECTION_CUE|CUE_RE/.test(code), false);
  });
});

// the seam hands the role resolver the brain MODULE, never the raw sqlite handle it was given.
describe('the voice-feedback seam passes the brain module', () => {
  const modelRoles = require('../llm/model-roles');

  test('defaultComplete calls completeForRole with the brain module, not the raw handle', async () => {
    const seen = [];
    const orig = modelRoles.completeForRole;
    modelRoles.completeForRole = async (opts) => { seen.push(opts); return { content: '{}', model: 'stub' }; };
    try {
      const rawHandle = { prepare: () => { throw new Error('the resolver must not touch the raw handle'); } };
      const seam = voiceFeedback.defaultComplete({ brainDb: rawHandle });
      await seam([{ role: 'user', content: 'hi' }], { maxTokens: 10 });
    } finally { modelRoles.completeForRole = orig; }
    assert.equal(seen.length, 1, 'one role call');
    assert.equal(seen[0].task, 'voice-feedback');
    assert.equal(typeof seen[0].brain?.getModelDefault, 'function', 'the brain module is the resolver argument');
    assert.equal(seen[0].brain?.prepare, undefined, 'the raw handle is not passed to the resolver');
  });
});
