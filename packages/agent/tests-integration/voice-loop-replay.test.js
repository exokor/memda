'use strict';

// The whole voice-feedback job, run ONCE over a fixture brain + a fixture
// CTM store, in the replay shape — an owner-prose draft session, the owner's correction, and the owner's
// own edit inside a Doc — plus the abuse case (an extractor that invents 1,000 rules).
//
// Integration tier: no network, no live brain, no live CTM, no model. The extractor is a stub; the CTM
// store is a temp SQLite fixture; the accepted-finals step is the REAL module (its daily scheduling is
// part of what this suite wires).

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
const acceptedFinals = require('../memory/accepted-finals');
// The whole-message layer, and the ONE cleaning primitive its stored original must equal.
const writingMessagePairs = require('../memory/writing-message-pairs');
const { cleanExemplarText } = require('../lib/exemplar-text');

const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
const { computeAuthorityRevision } = require('@memda/shared/agent-memory-origin-authority');
const { encodeSourceFence, bindPromptOrigins } = require('@memda/shared/agent-memory-source-binding');
const { commitConversationProjectionV2 } = require('../memory/conversation-projection-v2');
const { splitTrustedProjectionPage } = require('../memory/conversation-projection-custody');

const AT = 1_700_500_000_000;
const SESSION = 'replay-sess';
const PROMPT = 'Write a short announcement email to the team about the office move.';
const DRAFT = 'Hi all,\n\n'
  + 'We will permanently leave the Riverside office at the end of the quarter and move every team to the '
  + 'downtown hub. Badge access changes the week before, and the facilities team will publish the floor '
  + 'plan once the movers confirm the schedule.\n\nThanks for bearing with us.';
const FEEDBACK = '1. don\'t use the word "permanently". Just remove it is ok.\n'
  + '2. I would say "We are leaving the Riverside office at the end of the quarter" instead.';
const P1 = 'Office move update for the whole team.';
const P2 = 'We will close the Riverside office at the end of the quarter and move every team to the downtown hub.';
const P2_EDITED = 'We will shut the Riverside office at the end of the quarter and move every team to the downtown hub.';
const P3 = 'Badge access changes the week before the move.';

let dir;
let custodySeq = 0;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-voice-loop-replay-'));
});

after(() => {
  try { brain.closeDb(true); } catch { /* expected: a fixture handle that was already released */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

function freshBrain(name) {
  try { brain.closeDb(true); } catch { /* expected: the previous fixture handle was already released */ }
  return cloneDb(dir, { name: `${name}.db` });
}

// The replay shape: one owner-prose session (prompt -> draft -> the owner's reply) plus the Doc snapshots
// the owner edited between two agent read-backs.
function replayCtmFixture(name) {
  const db = new Database(path.join(dir, `${name}.ctm.db`));
  db.exec(`
    CREATE TABLE conversation_text_items_v2 (
      item_id INTEGER PRIMARY KEY, stable_key TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL,
      turn_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, created_at_ms INTEGER NOT NULL
    );
    CREATE TABLE agent_doc_snapshots (
      source_path TEXT NOT NULL, call_key TEXT NOT NULL, session_id TEXT NOT NULL, doc_id TEXT NOT NULL,
      kind TEXT NOT NULL, text TEXT NOT NULL, at_ms INTEGER NOT NULL,
      PRIMARY KEY (source_path, call_key)
    );
  `);
  const item = db.prepare(
    `INSERT INTO conversation_text_items_v2 (item_id, stable_key, session_id, turn_id, kind, text, created_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  item.run(1, 'k1', SESSION, 't1', 'user_prompt', PROMPT, AT);
  item.run(2, 'k2', SESSION, 't1', 'assistant_final', DRAFT, AT + 1000);
  item.run(3, 'k3', SESSION, 't2', 'user_prompt', FEEDBACK, AT + 2000);
  const snapshot = db.prepare(
    `INSERT INTO agent_doc_snapshots (source_path, call_key, session_id, doc_id, kind, text, at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  snapshot.run('/t.jsonl', 'w1', SESSION, 'doc-replay', 'write', [P1, P2, P3].join('\n'), AT + 3000);
  snapshot.run('/t.jsonl', 'r1', SESSION, 'doc-replay', 'read', [P1, P2_EDITED, P3].join('\n'), AT + 4000);
  return db;
}

// The rule's stored reference is `ctm:<session_id>`; writing-pack reads a `ctm:` reference as a
// SESSION SCOPE, so the retained custody-bearing projection has to be scoped to the root the stored
// reference names (the same shape tests-integration/voice-feedback.test.js commits).
function commitProvedOwnerPrompt(sessionId, text) {
  custodySeq += 1;
  const sourceId = `src-replay-${custodySeq}`;
  const fingerprint = 'c'.repeat(64);
  const start = 100 + custodySeq * 7000;
  const end = start + text.length;
  const answerEnd = end + 'acknowledged'.length;
  const key = `replay-prompt-${custodySeq}`;
  const origin = {
    origin_id: `replay-origin-${custodySeq}`, ctm_session_id: sessionId, provider_session_id: `${sessionId}-prov`,
    process_generation: 1, actor: 'owner', source: 'owner_ui', submission_id: null,
    text_sha256: sourceTextSha256(text),
    source_cursor: encodeSourceFence({ v: 1, unit: 'byte', source_id: sourceId, source_fingerprint: fingerprint, position: start }),
    coverage_epoch: `epoch-replay-${custodySeq}`,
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
  const projection = {
    stableKey: key, sessionId, turnId: `turn-${key}`, kind: 'user_prompt', text, provenance: 'human',
    provider: 'claude', model: null, createdAtMs: 1_000,
    positionKey: String(custodySeq).padStart(20, '0'),
  };
  commitConversationProjectionV2(brain.getDb(), [projection], {
    trustedProjectionBindings: splitTrustedProjectionPage(
      [{ ...projection, authority: bound.entries.get(key).authority_json }], { originSchema: 1 },
    ).bindings,
  });
  // The note store proves a stated rule only from a prompt CTM's own feed delivered, which the
  // subscriber records as origin `ctm` (the production ingest shape).
  brain.getDb().prepare(
    "INSERT OR REPLACE INTO conversation_projection_origins_v2(stable_key, origin) VALUES (?, 'ctm')",
  ).run(key);
}

function rowsFor(memoryType) {
  return brain.getDb().prepare(
    "SELECT id, content, metadata FROM memories WHERE source = 'memda-writing' AND memory_type = ?",
  ).all(memoryType).map((row) => ({ id: row.id, content: row.content, meta: JSON.parse(row.metadata) }));
}

function runJob({ ctm, complete }) {
  return voiceFeedback.runVoiceFeedbackJob({
    nowMs: AT + 10_000,
    log: { log: () => {}, error: () => {} },
    deps: {
      sinceMs: AT - 1,
      openCtmDb: () => ({ db: ctm, close: () => ctm.close() }),
      complete,
      recordEditPair: writingPairs.recordEditPair,
      // The formerly CLI-only accepted-finals scan rides this job; the REAL module is driven here.
      scanAcceptedFinals: acceptedFinals.scanAcceptedFinals,
    },
  });
}

describe('voice-loop replay', () => {
  test('one run learns the rule, the correction pair and the owner\'s Doc edit', async () => {
    freshBrain('replay');
    const ctm = replayCtmFixture('replay');
    commitProvedOwnerPrompt(SESSION, FEEDBACK);

    const result = await runJob({
      ctm,
      complete: async () => JSON.stringify({
        rules: [{
          text: 'Do not use "permanently".',
          avoid: ['permanently'],
          evidence_quote: 'don\'t use the word "permanently"',
        }],
        rewrites: [{
          draft_span: 'We will permanently leave the Riverside office at the end of the quarter',
          owner_text: 'We are leaving the Riverside office at the end of the quarter',
        }],
      }),
    });

    assert.equal(result.exchanges, 1, 'one draft -> owner reply exchange');
    assert.equal(result.rules, 1);
    assert.equal(result.rules_unproved, 0);
    assert.equal(result.llm_error, 0);
    assert.equal(result.rewrites, 1, 'the owner\'s quoted replacement is one correction pair');
    assert.equal(result.doc.pairs, 1, 'the paragraph the owner changed inside the Doc is one edit pair');
    assert.ok(result.accepted_finals && result.accepted_finals.scanned === 0,
      'the accepted-finals scan ran over the fixture (no owner sends)');

    // With the writing-note store on (the default) the learned rule is a STATED writing note in the
    // owner's own words, carrying the phrase the owner objected to; no legacy rule row is written.
    assert.equal(rowsFor('writing_rule').length, 0);

    const pairs = rowsFor('writing_pair');
    const byOrigin = new Map(pairs.map((pair) => [pair.meta.origin, pair]));
    assert.equal(pairs.length, 2);
    assert.equal(byOrigin.get('correction').meta.neutral,
      'We will permanently leave the Riverside office at the end of the quarter');
    assert.equal(byOrigin.get('correction').content, 'We are leaving the Riverside office at the end of the quarter');
    assert.equal(byOrigin.get('correction').meta.register, 'message');
    assert.equal(byOrigin.get('edit').meta.neutral, P2);
    assert.equal(byOrigin.get('edit').content, P2_EDITED);
    assert.equal(byOrigin.get('edit').meta.register, 'document');

    // The learned rule is what the next check enforces (the loop's own point).
    const pack = writingPack.buildVoicePack({ genre: '', surface: 'email' });
    assert.deepEqual(pack.rules.map((rule) => rule.summary), ['don\'t use the word "permanently"']);
    assert.equal(pack.rules[0].origin, 'stated');
    assert.deepEqual(pack.rules[0].avoid, ['permanently']);
    const checked = await writingPack.runWritingCheck(
      { draft: 'The team will permanently leave the Riverside office.', genre: '', surface: 'email' },
      { embed: async () => null },
    );
    assert.ok(checked.violations.some((violation) => violation.code === 'rule_dont'),
      'the check enforces the phrase the owner objected to');
  });

  test('an extractor that invents 1,000 rules stores none of them', async () => {
    freshBrain('replay-abuse');
    const ctm = replayCtmFixture('replay-abuse');
    commitProvedOwnerPrompt(SESSION, FEEDBACK);

    const invented = Array.from({ length: 1000 }, (unused, index) => ({
      text: `Invented preference number ${index}`,
      avoid: [`invented phrase ${index}`],
      evidence_quote: `the owner never said invented words number ${index}`,
    }));
    const result = await runJob({
      ctm,
      complete: async () => JSON.stringify({ rules: invented, rewrites: [] }),
    });

    assert.equal(result.rules, 0, 'not one invented rule is stored');
    assert.equal(result.rules_unproved, 1000);
    assert.equal(rowsFor('writing_rule').length, 0);
    assert.equal(rowsFor('writing_pair').length, 1, 'the Doc edit is unaffected by the extractor');
    assert.deepEqual(writingPack.buildVoicePack({ genre: '', surface: 'email' }).rules, [],
      'the pack carries no rule nothing proved');
  });
});

// ------------------------------------------------------------------------------------------------
// The
// whole-message layer. The LLM is a stub whose briefs are DERIVED from the fixture text, so the
// digits-only fact check (writing-pairs.js `digitKey`) is what decides what gets stored. All fixtures
// are invented prose.

// Three multi-paragraph owner emails, each carrying numbers the brief must keep.
const MSG_EMAIL_1 = 'The 3 vendors we shortlisted last quarter have all sent their pricing, and the '
  + '12 page summary sits in the shared folder.\n\nPlease read it before Thursday and add any questions '
  + 'you still have.\n\nI will book a 45 minute review call for Friday morning and circulate the notes '
  + 'right afterwards.\n\nThanks for pushing this forward.';
const MSG_EMAIL_2 = 'Two things before the launch next month.\n\nFirst, the 7 rollout regions each need '
  + 'an owner, and we should confirm the 2 candidates we discussed.\n\nSecond, the migration guide is '
  + 'still a draft of about 30 pages and reads badly in places.\n\nLet me know what you can take on.';
const MSG_EMAIL_3 = 'Quick update on the support queue.\n\nWe closed 18 tickets this week and 4 are '
  + 'still waiting on the vendor, which is slower than we hoped.\n\nI would like to move the weekly '
  + 'triage to Tuesday and shorten it to 25 minutes.\n\nAny objection, tell me before then.';

/** One owner `email_sent` row through the fixture handle (the shape `messageUnits` reads). */
function insertEmailRow({ id, content, timestamp, metadata = null }) {
  brain.getDb().prepare(
    `INSERT INTO memories
       (id, source, source_id, source_channel, memory_type, direction, content, metadata, timestamp, occurred_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, 'gmail', `${id}:src`, null, 'email_sent', 'outbound', content,
    metadata == null ? null : JSON.stringify(metadata), timestamp, Date.parse(timestamp) || null);
}

/**
 * The items the seam received, reconstructed across multi-paragraph messages: an item starts at a
 * line beginning `N. `, and everything until the next such line belongs to it.
 */
function briefItems(messages) {
  const content = String(messages[0].content);
  const marker = `${writingMessagePairs.BRIEF_PROMPT}\n\n`;
  assert.ok(content.startsWith(marker), 'the prompt is the fixed brief instruction plus numbered items');
  return content.slice(marker.length).split(/\n(?=\d+\.\s)/).map((part) => part.replace(/^\d+\.\s/, ''));
}

/** One line per paragraph, word order reversed: digits survive, wording does not (so it is a brief). */
function briefReplyFor(items, { dropNumbersFrom = null } = {}) {
  return items.map((text, index) => {
    let brief = text.split(/\n{2,}/).map((p) => p.split(/\s+/).reverse().join(' ')).join('\n');
    if (index === dropNumbersFrom) brief = brief.replace(/\d+/g, '');
    return brief;
  });
}

/**
 * The parser at the other end (`parseStringArray`, memory/writing-pairs.js:430)
 * accepts ONLY a JSON array of strings, and `buildMessagePairs` requires one string per numbered message
 * (`replies.length === batch.length`). The prompt the seam receives must therefore ASK for that shape. A
 * fake that answered JSON to any prompt would hide a contract break -- the exact production bug this file
 * now guards -- so `makeBriefComplete` refuses a prompt that does not ask for it.
 */
function assertPromptAsksForJsonArray(content) {
  const text = String(content);
  assert.match(text, /JSON array of strings/i,
    'the content-brief prompt must ask for a JSON array of strings (parseStringArray accepts only that)');
  assert.match(text, /same order, same count/i,
    'the content-brief prompt must state the order/count the parser enforces');
}

/** A stub `complete` that answers with a JSON array of one derived brief per item. */
function makeBriefComplete(options = {}) {
  const calls = [];
  const seam = async (messages, opts = {}) => {
    assertPromptAsksForJsonArray(messages[0].content);
    const items = briefItems(messages);
    calls.push({ count: items.length, maxTokens: opts.maxTokens });
    return JSON.stringify(briefReplyFor(items, options));
  };
  seam.calls = calls;
  return seam;
}

describe('message pairs', () => {
  test('3 multi-paragraph owner emails build 3 message pairs of the cleaned original', async () => {
    const db = freshBrain('msg-build.db');
    const emails = [
      { id: 'msg-1', content: MSG_EMAIL_1, timestamp: '2026-03-01T00:00:00Z' },
      { id: 'msg-2', content: MSG_EMAIL_2, timestamp: '2026-03-02T00:00:00Z' },
      { id: 'msg-3', content: MSG_EMAIL_3, timestamp: '2026-03-03T00:00:00Z' },
    ];
    for (const email of emails) insertEmailRow(email);

    const result = await writingMessagePairs.buildMessagePairs({
      surface: 'email', complete: makeBriefComplete(), brainDb: db,
    });

    assert.equal(result.written, 3);
    assert.equal(result.skipped.fact_mismatch, 0);
    assert.equal(result.skipped.llm_error, 0);
    assert.equal(result.skipped.duplicate, 0);
    assert.equal(result.gap, null);

    const rows = rowsFor('writing_pair');
    assert.equal(rows.length, 3);
    const byId = new Map(rows.map((row) => [row.meta.source_memory_id, row]));
    for (const email of emails) {
      const row = byId.get(email.id);
      assert.ok(row, `one row per email (${email.id})`);
      assert.equal(row.content, cleanExemplarText(email.content), 'content is the cleaned original, byte for byte');
      assert.equal(row.content, email.content, 'the fixture has nothing to strip, so cleaned === original');
      assert.equal(row.meta.unit, 'message');
      assert.equal(row.meta.register, 'message');
      assert.equal(row.meta.surface, 'email');
      assert.equal(row.meta.origin, 'synthetic');
      assert.ok(row.meta.split === 'train' || row.meta.split === 'heldout', 'split is set');
      assert.equal(row.meta.built_with.prompt_sha, writingMessagePairs.briefPromptSha());
      assert.equal(row.meta.built_with.model, null);
      assert.equal(typeof row.meta.neutral, 'string');
      assert.ok(row.meta.neutral.length > 0, 'the brief is stored as the neutral side');
    }
  });

  test('a brief missing a number is dropped as fact_mismatch', async () => {
    const db = freshBrain('msg-fact-mismatch.db');
    insertEmailRow({ id: 'msg-b1', content: MSG_EMAIL_1, timestamp: '2026-03-01T00:00:00Z' });
    insertEmailRow({ id: 'msg-b2', content: MSG_EMAIL_2, timestamp: '2026-03-02T00:00:00Z' });
    insertEmailRow({ id: 'msg-b3', content: MSG_EMAIL_3, timestamp: '2026-03-03T00:00:00Z' });

    const result = await writingMessagePairs.buildMessagePairs({
      surface: 'email', complete: makeBriefComplete({ dropNumbersFrom: 0 }), brainDb: db,
    });

    assert.equal(result.skipped.fact_mismatch, 1, 'the digits-losing brief is refused');
    assert.equal(result.written, 2);
    assert.equal(rowsFor('writing_pair').length, 2);
  });

  test('a rerun writes 0 (already-paired originals are skipped before any call)', async () => {
    const db = freshBrain('msg-rerun.db');
    insertEmailRow({ id: 'msg-c1', content: MSG_EMAIL_1, timestamp: '2026-03-01T00:00:00Z' });
    insertEmailRow({ id: 'msg-c2', content: MSG_EMAIL_2, timestamp: '2026-03-02T00:00:00Z' });
    insertEmailRow({ id: 'msg-c3', content: MSG_EMAIL_3, timestamp: '2026-03-03T00:00:00Z' });

    const first = await writingMessagePairs.buildMessagePairs({
      surface: 'email', complete: makeBriefComplete(), brainDb: db,
    });
    assert.equal(first.written, 3);

    const complete = makeBriefComplete();
    const again = await writingMessagePairs.buildMessagePairs({ surface: 'email', complete, brainDb: db });
    assert.equal(again.written, 0, 'a rerun writes nothing');
    assert.equal(again.skipped.duplicate, 0);
    assert.equal(complete.calls.length, 0, 'no model call is paid for an already-stored pair');
    assert.equal(rowsFor('writing_pair').length, 3, 'the store still holds exactly the first run');
  });

  test('selectMessagePairs ranks by content overlap and takes whole pairs within budget', () => {
    const db = freshBrain('msg-select.db');
    const prompt_sha = writingMessagePairs.briefPromptSha();
    const seed = (id, neutral, original, unit, timestamp) => {
      const metadata = { register: 'message', surface: 'email', neutral, origin: 'synthetic',
        source_memory_id: `src-${id}`, built_with: { model: null, prompt_sha }, split: 'train', revoked_at: null };
      if (unit !== undefined) metadata.unit = unit;
      brain.getDb().prepare(
        `INSERT INTO memories
           (id, source, source_id, source_channel, memory_type, direction, content, metadata, timestamp, occurred_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, 'memda-writing', id, null, 'writing_pair', 'outbound', original,
        JSON.stringify(metadata), timestamp, Date.parse(timestamp) || null);
    };
    seed('mA', 'alpha beta gamma delta', 'orig A text', 'message', '2026-01-01T00:00:00Z');
    seed('mB', 'alpha beta epsilon', 'orig B text', 'message', '2026-02-01T00:00:00Z');
    seed('mC', 'omega psi chi', 'orig C text', 'message', '2026-03-01T00:00:00Z');
    // Matches everything but `unit`: a sentence-layer row must never be served by this reader.
    seed('mS', 'alpha beta gamma delta', 'sentence row text', undefined, '2026-04-01T00:00:00Z');

    const all = writingMessagePairs.selectMessagePairs({ surface: 'email', brainDb: db, budget: 100000 });
    assert.deepEqual(all.map((pair) => pair.original), ['orig C text', 'orig B text', 'orig A text'],
      'without content: newest first, and the unit-less row is not a message pair');

    const content = 'alpha beta gamma';
    const ranked = writingMessagePairs.selectMessagePairs({ surface: 'email', content, brainDb: db, budget: 100000 });
    assert.deepEqual(ranked.map((pair) => pair.original), ['orig A text', 'orig B text', 'orig C text'],
      'with content: the overlapping brief ranks first');

    const sizeA = 'alpha beta gamma delta'.length + 'orig A text'.length;
    const sizeB = 'alpha beta epsilon'.length + 'orig B text'.length;
    assert.equal(writingMessagePairs.selectMessagePairs({ surface: 'email', content, brainDb: db, budget: sizeA }).length, 1,
      'the first pair is taken whole');
    assert.equal(writingMessagePairs.selectMessagePairs({ surface: 'email', content, brainDb: db, budget: sizeA + sizeB - 1 }).length, 1,
      'a pair that does not fit whole is not split');
    assert.equal(writingMessagePairs.selectMessagePairs({ surface: 'email', content, brainDb: db, budget: 1 }).length, 0,
      'a budget smaller than any pair takes nothing');
  });

  test('an llm_error batch is counted, not thrown', async () => {
    const db = freshBrain('msg-llm-error.db');
    insertEmailRow({ id: 'msg-e1', content: MSG_EMAIL_1, timestamp: '2026-03-01T00:00:00Z' });
    insertEmailRow({ id: 'msg-e2', content: MSG_EMAIL_2, timestamp: '2026-03-02T00:00:00Z' });
    insertEmailRow({ id: 'msg-e3', content: MSG_EMAIL_3, timestamp: '2026-03-03T00:00:00Z' });

    const complete = async () => { throw new Error('model down'); };
    const result = await writingMessagePairs.buildMessagePairs({ surface: 'email', complete, brainDb: db });

    assert.equal(result.written, 0);
    assert.equal(result.skipped.llm_error, 3, 'the whole failed batch is counted');
    assert.equal(rowsFor('writing_pair').length, 0);
  });

  test('a prose reply (no JSON) writes nothing and counts every candidate as llm_error', async () => {
    const db = freshBrain('msg-prose.db');
    insertEmailRow({ id: 'msg-p1', content: MSG_EMAIL_1, timestamp: '2026-03-01T00:00:00Z' });
    insertEmailRow({ id: 'msg-p2', content: MSG_EMAIL_2, timestamp: '2026-03-02T00:00:00Z' });
    insertEmailRow({ id: 'msg-p3', content: MSG_EMAIL_3, timestamp: '2026-03-03T00:00:00Z' });

    // The observed production failure mode: the model answers in prose, which `parseStringArray` rejects.
    // The batch must surface as `llm_error`, never as a silent zero-write run.
    const complete = async () => 'Here is a content brief for each message, written in prose.';
    const result = await writingMessagePairs.buildMessagePairs({ surface: 'email', complete, brainDb: db });

    assert.equal(result.written, 0);
    assert.equal(result.skipped.llm_error, 3, 'every candidate in the failed batch is counted');
    assert.equal(result.skipped.fact_mismatch, 0);
    assert.equal(rowsFor('writing_pair').length, 0);
  });

  test('dry run: the calls are made, nothing is written, the would-be pairs come back', async () => {
    const db = freshBrain('msg-dry-run.db');
    insertEmailRow({ id: 'msg-f1', content: MSG_EMAIL_1, timestamp: '2026-03-01T00:00:00Z' });
    insertEmailRow({ id: 'msg-f2', content: MSG_EMAIL_2, timestamp: '2026-03-02T00:00:00Z' });

    const complete = makeBriefComplete();
    const result = await writingMessagePairs.buildMessagePairs({
      surface: 'email', complete, brainDb: db, dryRun: true,
    });

    assert.equal(result.written, 0);
    assert.equal(result.dry_run, true);
    assert.equal(result.would_write, 2);
    assert.equal(result.pairs.length, 2);
    assert.equal(complete.calls.length, 1, 'the model is still called');
    for (const pair of result.pairs) {
      assert.equal(cleanExemplarText(pair.original), pair.original);
      assert.ok(pair.brief.length > 0);
      assert.ok(pair.source_memory_id);
    }
    assert.equal(rowsFor('writing_pair').length, 0, 'a dry run writes nothing');
  });

  test('messageUnits is the whole cleaned message, and honours the row filters', () => {
    const db = freshBrain('msg-units.db');
    insertEmailRow({ id: 'msg-g-owner', content: MSG_EMAIL_1, timestamp: '2026-03-03T00:00:00Z' });
    // The ai_assisted flag a relabel backfill stamps: never voice.
    insertEmailRow({ id: 'msg-g-ai', content: MSG_EMAIL_2, timestamp: '2026-03-02T00:00:00Z', metadata: { ai_assisted: true } });
    // Below the exemplar prose floor.
    insertEmailRow({ id: 'msg-g-short', content: 'too short.', timestamp: '2026-03-01T00:00:00Z' });

    const units = writingMessagePairs.messageUnits({ surface: 'email', brainDb: db });
    assert.equal(units.length, 1);
    assert.equal(units[0].text, MSG_EMAIL_1, 'the whole cleaned message, not a sentence');
    assert.ok(units[0].text.includes('\n\n'), 'paragraphing survives');
    assert.equal(units[0].source_memory_id, 'msg-g-owner');
  });
});
